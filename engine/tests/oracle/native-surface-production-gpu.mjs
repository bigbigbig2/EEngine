import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import {
  VSM_PROJECTION_CONSTANT_BYTES,
  VSM_CONTROL_WORD,
  VSM_PARAMETERS_WORD
} from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
import { beginRendererCapture, finishRendererCapture } from "./diagnostic-fixture.mjs";
import { nativeScopeSummary } from "../../.test-dist/devtools/FrameQueries.js";

import { GeometryProductBytePool } from "../../.test-dist/gpu/GeometryProductBytePool.js";
import { selectGeometryProductResidencyProfileV1 } from "../../.test-dist/gpu/GeometryProductResidencyProfile.js";
import {
  VIEW_GEOMETRY_CONTROL_BYTES,
  VIEW_GEOMETRY_CONTROL_OFFSETS
} from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { GPU_FRAME_INSTANCE_STRIDE, GPU_FRAME_INSTANCE_OFFSETS } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";

import { geometryProductGpuBudgetEvidence } from "../../.test-dist/gpu/GeometryProductGpuBudget.js";

import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { pipelineCompilationConcurrency } from "../../.test-dist/gpu/PipelineCompilationQueue.js";
import { VSM_FILTER_MODES } from "../../.test-dist/gpu/GpuVsmFilterAbi.js";
import { VSM_DEFAULT_SETTINGS, effectiveVsmFilterMode } from "../../.test-dist/render/vsm/VsmSettings.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { Texture, TextureImage } from "../../.test-dist/texture/Texture.js";
import { TransparencyMode, DrawSide } from "../../.test-dist/material/enums.js";
import { authoredTexture, evaluationImageKernels } from "./texture-fixture.mjs";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { RenderDebugView } from "../../.test-dist/debug/RenderDebugView.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { decodeVisibilityKey, GPU_VISIBILITY_KEY_MRT_BIT } from "../../.test-dist/gpu/GpuVisibilityKeyAbi.js";
import { HOT_RASTER_CLUSTER_WORDS, HOT_RASTER_CLUSTER_OFFSETS, RESIDENT_CLUSTER_BYTES }
  from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_OFFSETS } from "../../.test-dist/gpu/GpuInstanceAbi.js";

import { validateGeometryQueryIndex } from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { GeometryQueryCoverage } from "../../.test-dist/gpu/GeometryQueryCoverage.js";

const check = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};
const convert = ([r, g, b]) => [
  0.627404 * r + 0.329282 * g + 0.0433136 * b,
  0.069097 * r + 0.91954 * g + 0.0113612 * b,
  0.0163916 * r + 0.0880132 * g + 0.895595 * b
];

/** Real Renderer demand closure. The bounded case projects a 2048 capability
 * ceiling onto a real device: core WebGPU clamps requests below its default,
 * so this tests the bounded production graph, not adapter limit negotiation. */
export async function runFinalPixelFeatureDemandGpuOracle() {
  const { installDungeonGpuAudit } = await import("../../../validation/tools/dungeon-gpu-audit.mjs");
  installDungeonGpuAudit();
  const cases = [];
  for (const { physicalSun, authoredIbl } of [
    { physicalSun: false, authoredIbl: false },
    { physicalSun: false, authoredIbl: true },
    { physicalSun: true, authoredIbl: false }
  ]) {
    const adapter = await navigator.gpu.requestAdapter({
      powerPreference: "high-performance",
      featureLevel: "core"
    });
    check(adapter, "Feature demand oracle requires a hardware adapter");
    const features = [
      "core-features-and-limits",
      "indirect-first-instance",
      "texture-formats-tier1",
      "texture-compression-bc"
    ];
    for (const optional of ["primitive-index", "subgroups", "timestamp-query"]) {
      if (adapter.features.has(optional)) features.push(optional);
    }
    const actualDevice = await adapter.requestDevice({
      requiredFeatures: features,
      requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
    });
    const errors = [];
    actualDevice.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const boundedLimits = new Proxy(actualDevice.limits, {
      get(target, key) {
        return key === "maxTextureDimension2D" ? 2048 : Reflect.get(target, key, target);
      }
    });
    const device = physicalSun
      ? new Proxy(actualDevice, {
          get(target, key) {
            if (key === "limits") return boundedLimits;
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
        })
      : actualDevice;
    const renderer = new Renderer({
      autoExposure: false,
      fixedExposure: 1,
      imageTextureKernels: await evaluationImageKernels()
    });
    const actualContext = new OffscreenCanvas(192, 128).getContext("webgpu");
    // WebIDL requires the real device at the canvas boundary. All allocation
    // and encoding methods above likewise bind directly to the real device.
    const context = physicalSun
      ? new Proxy(actualContext, {
          get(target, key) {
            if (key === "configure")
              return (options) => target.configure({ ...options, device: actualDevice });
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
        })
      : actualContext;
    let readback = null;
    let frame = null;
    try {
      await renderer.initialize({
        device,
        adapter,
        context,
        config: { enablePhysicalEnvironment: physicalSun }
      });
      renderer.resize(192, 128);
      check(
        physicalSun ? renderer._vsm?.profile === "vsm-directional-bounded" : renderer._vsm === null,
        "VSM allocation did not follow Physical Sun/profile demand"
      );
      const scene = new Scene();
      if (authoredIbl) {
        const image = new TextureImage();
        image.width = image.height = 7;
        image.depth = 1;
        image.data_type = "float32";
        image.color_space = 2;
        image.source = new Float32Array(7 * 7 * 4).fill(0.25).buffer;
        scene.lights.environment = Texture.from(image);
      }
      const geometry = new BoxGeometry();
      const material = new StandardMaterial();
      scene.add(Mesh.from(geometry, material));
      const sun = new DirectionalLight();
      sun.intensity = 2;
      sun.setDirection([0.3, -1, -0.4]);
      scene.add(sun);
      const point = new PointLight();
      point.intensity = 2;
      point.distance = 15;
      point.position.set(0, 1, 3);
      scene.add(point);
      await renderer.prepare(scene);
      const camera = new PerspectiveCamera();
      camera.aspect = 192 / 128;
      camera.position.set(0, 0, 4);
      camera.lookAt({ x: 0, y: 0, z: 0 });
      camera.update();
      const prepare = renderer._defaultViewState.surface.prepareFrameNow.bind(
        renderer._defaultViewState.surface
      );
      renderer._defaultViewState.surface.prepareFrameNow = (input, ...rest) => {
        frame = input;
        return prepare(input, ...rest);
      };
      const encode = renderer._defaultViewState.surface.encode.bind(renderer._defaultViewState.surface);
      renderer._defaultViewState.surface.encode = (encoder) => {
        encode(encoder);
        if (readback) {
          encoder.copyTextureToBuffer(
            { texture: frame.output },
            { buffer: readback, bytesPerRow: 1536 },
            [192, 128]
          );
        }
      };
      const tick = async () => {
        const start = renderer.frame_count;
        const deadline = performance.now() + 60_000;
        while (renderer.frame_count === start && performance.now() < deadline) {
          renderer.render(scene, camera);
          await actualDevice.queue.onSubmittedWorkDone();
          if (renderer.frame_count === start) await new Promise((resolve) => setTimeout(resolve, 5));
        }
        check(
          renderer.frame_count !== start,
          `Feature demand frame deferred: ${renderer._lastFrameDeferral}`
        );
      };
      const domains = [];
      for (const scale of [1, 0.73, 1]) {
        renderer.setResolutionScale(scale);
        await tick();
        const program = renderer._lastFrameGraph.program;
        check(program.stages.includes("vsm") === physicalSun, "VSM stage has no Physical Sun consumer");
        check(program.products.includes("shadow-sampling") === physicalSun, "Shadow product demand mismatch");
        check(program.stages.includes("native-taa"), "Temporal domain mismatch");
        domains.push({ scale, stages: program.stages });
      }
      // Pause/step belongs to the caller's render loop: no render call must
      // advance histories, and one resumed successful call advances once.
      const pausedCount = renderer.frame_count;
      const pausedSeed = renderer._defaultViewState.seed.readIndex;
      const pausedColor = renderer._defaultViewState.nativeTaa.readIndex;
      await actualDevice.queue.onSubmittedWorkDone();
      await new Promise((resolve) => setTimeout(resolve, 20));
      check(
        renderer.frame_count === pausedCount &&
          renderer._defaultViewState.seed.readIndex === pausedSeed &&
          renderer._defaultViewState.nativeTaa.readIndex === pausedColor,
        "Paused caller advanced Temporal ownership"
      );
      await tick();
      check(
        renderer.frame_count === pausedCount + 1 &&
          renderer._defaultViewState.seed.readIndex !== pausedSeed &&
          renderer._defaultViewState.nativeTaa.readIndex !== pausedColor,
        "Single-step did not publish exactly one Temporal frame"
      );
      readback = actualDevice.createBuffer({
        size: 1536 * 128,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      await tick();
      await readback.mapAsync(GPUMapMode.READ);
      const values = new Uint16Array(readback.getMappedRange());
      let positive = 0;
      for (let i = 0; i < values.length; i += 4) {
        for (let channel = 0; channel < 3; channel++) {
          const value = decodeFloat16(values[i + channel]);
          check(Number.isFinite(value), "Feature demand produced nonfinite HDR");
          if (value > 0) positive++;
        }
      }
      check(
        positive > 0,
        `Lights produced no radiance: physicalSun=${physicalSun}, authoredIbl=${authoredIbl}`
      );
      readback.unmap();
      readback.destroy();
      readback = null;
      material.is_unlit = true;
      await tick();
      check(!renderer._lastFrameGraph.program.stages.includes("vsm"), "All-unlit retained VSM work");
      material.is_unlit = false;
      await tick();
      check(
        renderer._lastFrameGraph.program.stages.includes("vsm") === physicalSun,
        "Lit return lost VSM demand"
      );
      check(errors.length === 0, `Feature demand validation errors: ${errors}`);
      cases.push({
        physicalSun,
        authoredIbl,
        profile: renderer._vsm?.profile ?? "absent",
        domains,
        positive,
        callerPauseStep: true,
        errors
      });
    } finally {
      readback?.destroy();
      renderer.destroy();
      await actualDevice.queue.onSubmittedWorkDone();
      actualDevice.destroy();
    }
  }
  const audit = window.dungeonGpuAudit.snapshot();
  check(
    audit.bytes === 0 && audit.unknownFormats.length === 0,
    `Feature demand leaked ${audit.bytes} API bytes`
  );
  return {
    cases,
    releaseBytes: audit.bytes,
    scope: "Real no-Sun Renderer and capability-projected bounded Renderer; no adapter negotiation claim"
  };
}

/** Real Renderer entry, with readback instrumentation after actual native shading.
 * No replacement output, correctness shortcut or isolated renderer is installed.
 * The renderer negotiates its own device because its complete capability profile
 * is larger than the component-oracle host's profile. Its errors are checked here.
 */
export async function runNativeSurfaceProductionGpuOracle(
  _device,
  productGeometry = false,
  authoredEnvironment = false,
  filterPerformance = false,
  frontendClosure = false,
  geometryCurrent = false
) {
  const phase = (name) => console.info(`native-surface-production: ${name}`);
  phase("initialize");
  const { installDungeonGpuAudit } = await import("../../../validation/tools/dungeon-gpu-audit.mjs");
  installDungeonGpuAudit();
  let renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels()
  });
  const canvas = new OffscreenCanvas(384, 224);
  const context = canvas.getContext("webgpu");
  check(context !== null, "Production oracle needs a WebGPU canvas");
  await renderer.initialize({ context });
  renderer.resize(384, 224);
  let device = renderer.device;
  const errors = [];
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
  const scene = new Scene();
  if (authoredEnvironment) {
    const image = new TextureImage();
    image.width = image.height = 7;
    image.depth = 1;
    image.data_type = "float32";
    image.color_space = 2;
    image.source = new Float32Array(7 * 7 * 4).fill(0.25).buffer;
    scene.lights.environment = Texture.from(image);
  }
  const geometry = new BoxGeometry(1.4, 1.4, 1.4);
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.input("tint", 3, "dynamic", { low: 0, high: 1 }));
  graph.output("alpha", graph.constant(1));
  const definition = { schemaVersion: 1, graph: graph.build() };
  const materials = Array.from({ length: 5 }, () => new StandardMaterial());
  materials.forEach((material, index) => {
    material.is_unlit = index < 4;
    material.diffuse_color.r = 0.2 + index * 0.08;
    material.diffuse_color.g = 0.3;
    material.diffuse_color.b = 0.1;
    if (index === 2 || index === 3) {
      material.appearance_definition = definition;
      material.appearance_inputs.set("tint", [0.1 + index * 0.1, 0.6, 0.2]);
    }
    if (index === 4) {
      material.clearcoat_factor = 0.4;
      material.roughness_factor = 0.4;
    }
  });
  materials[1].texture_albedo = await authoredTexture("base-color-srgb", () => [255, 255, 255, 102]);
  materials[1].transparency_mode = TransparencyMode.AlphaTested;
  materials[1].alpha_cutoff = 0.2;
  materials[4].texture_normal = await authoredTexture("normal-linear", (x, _y, size) => [
    x < size / 2 ? 144 : 112,
    128,
    253,
    255
  ]);
  materials[4].texture_orm = await authoredTexture("orm-linear", (x, _y, size) => [
    255,
    x < size / 2 ? 153 : 204,
    51,
    255
  ]);
  materials[4].metallic_factor = 0.6;
  materials[3].draw_side = DrawSide.Double;
  const meshes = materials.map((material, index) => {
    const matrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    matrix[12] = index < 4 ? -2.4 + index * 1.6 : 0;
    matrix[13] = index < 4 ? 0 : 1.6;
    if (index === 4) {
      // Prepared world attributes must match source reconstruction under a
      // mirrored nonuniform/sheared transform, including normal-map tangents.
      matrix[0] = -0.8;
      matrix[4] = 0.1;
      matrix[5] = 1.1;
      matrix[10] = 0.9;
    }
    return Mesh.from(geometry, material, matrix);
  });
  scene.add(...meshes);
  for (let index = 0; index < 8; index++) {
    const light = new PointLight();
    light.intensity = 2;
    light.distance = 15;
    light.position.set((index % 4) - 1.5, 2, 4);
    scene.add(light);
  }
  const sun = new DirectionalLight();
  sun.intensity = 2;
  sun.setDirection([0.3, -1, -0.4]);
  scene.add(sun);
  const camera = new PerspectiveCamera();
  camera.aspect = 384 / 224;
  camera.fovDegrees = 60;
  camera.position.set(0, 0.5, 7);
  camera.lookAt({ x: 0, y: 0.5, z: 0 });
  camera.update();
  const buffers = [];
  let capture = null;
  let residentRasterReadback = null;
  let counterfactual = null;
  let fail = false;
  let actualFrame = null;
  let hdrSnapshot = null;
  let growthRuntime = null;
  let growthSource = null;
  const queryProducts = [];
  let queryStreaming = null;
  let queryPublication = null;
  let geometryGrowth = null;
  let execution = null;
  let viewGeometryPeakBytes = 0;
  const WorkerClass = globalThis.Worker;
  let coldImageImportCount = 0;
  globalThis.Worker = class extends WorkerClass {
    postMessage(value, ...args) {
      if (value?.version === 5) coldImageImportCount++;
      return super.postMessage(value, ...args);
    }
  };
  const instrumentedSurfaces = new WeakSet();
  const instrumentSurface = (surface) => {
    if (instrumentedSurfaces.has(surface)) return;
    instrumentedSurfaces.add(surface);
    const prepare = surface.prepareFrameNow.bind(surface);
    surface.prepareFrameNow = (frame, ...rest) => {
      actualFrame = frame;
      return prepare(frame, ...rest);
    };
    // The actual graph has both NativeSurface/native opaque and the GBuffer
    // plus DeferredResolve producer. Capture the completed real product once,
    // including closure waves, not an older wrapper that the graph may bypass.
    const encode = surface.encode.bind(surface);
    const deferred = surface.encodeDeferredResolve.bind(surface);
    let combinedEncode=false;
    const captureEncoded = (encoder, frame) => {
      counterfactual?.encode(encoder, frame);
      const pitch = Math.ceil((frame.width * 8) / 256) * 256;
      const keyPitch = Math.ceil((frame.width * 8) / 256) * 256;
      const make = (size) => {
        const buffer = device.createBuffer({
          size,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        buffers.push(buffer);
        return buffer;
      };
      const hdr = make(pitch * frame.height),
        winner = make(keyPitch * frame.height),
        completion = make(VIEW_GEOMETRY_CONTROL_BYTES);
      encoder.copyTextureToBuffer({ texture: frame.output }, { buffer: hdr, bytesPerRow: pitch }, [
        frame.width,
        frame.height
      ]);
      encoder.copyTextureToBuffer({ texture: frame.visibility }, { buffer: winner, bytesPerRow: keyPitch }, [
        frame.width,
        frame.height
      ]);
      encoder.copyBufferToBuffer(frame.geometry.completion, 0, completion, 0, completion.size);
      const instances = make(frame.geometry.instances.size);
      encoder.copyBufferToBuffer(frame.geometry.instances, 0, instances, 0, instances.size);
      let residentRaster = null;
      if (geometryCurrent) {
        // Actual frozen frame: slot zero is the split-heap header, followed by
        // HotRasterCluster at slot*8. The whole raster prefix (not the cull
        // or cold streams) is copied in the same command as the winner image.
        const resident = frame.geometry.residentClusters;
        const bytes = Math.floor(resident.size / RESIDENT_CLUSTER_BYTES) * HOT_RASTER_CLUSTER_WORDS * 4;
        check(bytes >= 32 && (resident.usage & GPUBufferUsage.COPY_SRC) !== 0,
          "Missing actual COPY_SRC resident hot raster heap");
        if (residentRasterReadback?.size !== bytes) residentRasterReadback = make(bytes);
        residentRaster = residentRasterReadback;
        encoder.copyBufferToBuffer(resident, 0, residentRaster, 0, bytes);
      }
      capture = {
        hdr,
        winner,
        completion,
        instances,
        residentRaster,
        pitch,
        keyPitch,
        width: frame.width,
        height: frame.height
      };
      if (fail) {
        throw new Error("injected native production abort");
      }
    };
    surface.encode = (encoder) => {
      combinedEncode=true;
      try{encode(encoder);}finally{combinedEncode=false;}
      captureEncoded(encoder,actualFrame);
    };
    surface.encodeDeferredResolve = (encoder,resolve) => {
      const result=deferred(encoder,resolve);
      if(!combinedEncode){
        if(resolve?.lightingEntries)actualFrame={...actualFrame,lightingEntries:resolve.lightingEntries};
        captureEncoded(encoder,actualFrame);
      }
      return result;
    };
  };
  const renderObservation = renderer.renderFrame;
  // renderFrame is a synchronous boolean producer, not the retired generator.
  // A generator monkeypatch is lazy and would suppress the actual frame.
  renderer.renderFrame = function (observation, ...args) {
    instrumentSurface(observation.state.surface);
    return renderObservation.call(this, observation, ...args);
  };
  const instrument = () => {
    const visibility = renderer._visibilityFeature;
    const prepareVisibility = visibility.prepare.bind(visibility);
    visibility.prepare = (...args) => {
      const prepared = prepareVisibility(...args);
      execution = prepared.execution;
      viewGeometryPeakBytes = Math.max(viewGeometryPeakBytes, execution.capacity.payloadBytes);
      return prepared;
    };
    instrumentSurface(renderer._defaultViewState.surface);
  };
  instrument();
  const guardedDevices = new WeakSet();
  let rendering = false;
  const guardSynchronousPipelines = () => {
    if (guardedDevices.has(device)) return;
    guardedDevices.add(device);
    for (const name of ["createComputePipeline", "createRenderPipeline"]) {
      const create = device[name].bind(device);
      device[name] = (descriptor) => {
        check(!rendering, `Production render synchronously created ${descriptor.label ?? name}`);
        return create(descriptor);
      };
    }
  };
  const tick = async (renderScene = scene) => {
    // This oracle inspects the newly authored state. Continuing to render an
    // old committed world during asynchronous preparation is tested separately.
    await renderer.prepare(renderScene);
    const before = renderer.frame_count;
    capture=null;
    // A code-class mutation may compile new PSOs. Bound wall time, not 200
    // readiness polls (~1s); the required submitted frame/outputs stay exact.
    const deadline = performance.now() + 60_000;
    while (performance.now() < deadline) {
      guardSynchronousPipelines();
      rendering = true;
      try {
        renderer.render(renderScene, camera);
      } finally {
        rendering = false;
      }
      await device.queue.onSubmittedWorkDone();
      if (renderer.frame_count !== before) {
        check(capture !== null, "Production Surface did not encode");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const native = renderer.graphics.render_world.runtime(renderScene).nativeMaterials;
    throw new Error(
      `Native production readiness never completed: ${renderer._lastFrameDeferral}; ` +
        `candidateReady=${native.candidate?.ready}, surfaceReady=${renderer._defaultViewState.surface.canPrepareFrame()}`
    );
  };
  const inspectVsm = async () => {
    const resources = renderer._vsm;
    check(resources?.pageTable && resources?.rasterStatus, "Production VSM is disabled");
    const pages = device.createBuffer({
      size: resources.pageTable.size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const casters = device.createBuffer({
      size: 56,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    buffers.push(pages, casters);
    const encoder = device.createCommandEncoder({ label: "oracle/production VSM readback" });
    encoder.copyBufferToBuffer(resources.pageTable, 0, pages, 0, pages.size);
    encoder.copyBufferToBuffer(resources.rasterStatus, 0, casters, 0, 56);
    device.queue.submit([encoder.finish()]);
    await Promise.all([pages, casters].map((buffer) => buffer.mapAsync(GPUMapMode.READ)));
    const words = new Uint32Array(pages.getMappedRange());
    let allocated = 0,
      contentValid = 0;
    for (let word = 0; word < words.length; word += 12) {
      if ((words[word + 3] & 1) !== 0) {
        allocated++;
      }
      if ((words[word + 3] & 15) === 9) {
        contentValid++;
      }
    }
    const count = new Uint32Array(casters.getMappedRange()).slice();
    const candidateIncidences = count[12] + count[13] * 2 ** 32;
    const actualIncidences = count[9] + count[11] * 2 ** 32;
    check(candidateIncidences >= actualIncidences, "VSM candidate ranges omitted actual incidences");
    pages.unmap();
    casters.unmap();
    check(
      allocated > 0 && contentValid > 0 && count[0] === 0 && count[1] === count[2] && count[4] !== 0,
      `Production VSM must publish real pages/casters: ${allocated}/${contentValid}/${count}`
    );
    return {
      allocatedPages: allocated,
      contentValidPages: contentValid,
      sourceVertices: count[7],
      trianglePageIncidences: count[9] + count[11] * 2 ** 32,
      candidateIncidences,
      failure: count[0]
    };
  };
  const inspect = async (alphaVisible = true, requiredMaterials = [0, 1, 2, 3, 4]) => {
    check(errors.length === 0, `Production WebGPU errors: ${errors.join(" | ")}`);
    const current = capture;
    const mapped = [current.hdr, current.winner, current.completion, current.instances];
    if (geometryCurrent) mapped.push(current.residentRaster);
    await Promise.all(mapped.map((buffer) => buffer.mapAsync(GPUMapMode.READ)));
    const hdr = new Uint16Array(current.hdr.getMappedRange());
    const winner = new Uint32Array(current.winner.getMappedRange());
    const completion = new Uint32Array(current.completion.getMappedRange());
    const instanceWords = new Uint32Array(current.instances.getMappedRange());
    const residentWords = current.residentRaster && new Uint32Array(current.residentRaster.getMappedRange());
    const descriptors = new Set(), primitiveIds = new Set();
    const routePixels = {normal:0,mrt:0};
    if (geometryCurrent) check(residentWords[0] > 1 &&
      residentWords[0] * HOT_RASTER_CLUSTER_WORDS <= residentWords.length &&
      residentWords[1] === residentWords[0] * HOT_RASTER_CLUSTER_WORDS,
      "Frozen resident header does not describe captured HotRasterCluster prefix");
    check(completion[VIEW_GEOMETRY_CONTROL_OFFSETS.status / 4] === 0, "Incomplete production geometry");
    const runtime = renderer.graphics.render_world.runtime(scene);
    const sourceBySlot = new Map(
      runtime.nativeMaterials.materialSources.map((source) => [source.materialSlot, source.material])
    );
    const counts = new Map();
    const radianceCounts = new Map();
    let maximumError = 0;
    for (let y = 0; y < current.height; y++) {
      for (let x = 0; x < current.width; x++) {
        const at = (y * current.keyPitch) / 4 + x * 2;
        const key = decodeVisibilityKey([winner[at], winner[at + 1]]);
        check(key.kind !== "invalid", "Native Surface emitted an invalid ABI5 winner "+JSON.stringify({
          x,y,raw:[winner[at],winner[at+1]],format:actualFrame.visibility.format,completion:[...completion.slice(0,32)],
          width:current.width,height:current.height,firstWords:[...winner.slice(0,16)]
        }));
        if (key.kind === "empty") {
          continue;
        }
        if (geometryCurrent) {
          const slot = key.descriptorSlot, desc = slot * HOT_RASTER_CLUSTER_WORDS;
          check(slot > 0 && slot < residentWords[0],
            "Winner descriptor outside frozen resident capacity "+JSON.stringify({x,y,key,capacity:residentWords[0]}));
          const packed = residentWords[desc + HOT_RASTER_CLUSTER_OFFSETS.countsFormatFlags];
          const vertexCount = packed & 255, triangleCount = (packed >>> 8) & 255;
          check(vertexCount > 0 && triangleCount > 0 && key.localPrimitive < triangleCount,
            "Winner primitive outside actual resident hot raster descriptor "+JSON.stringify({x,y,key,packed,vertexCount,triangleCount}));
          routePixels[(winner[at+1] & GPU_VISIBILITY_KEY_MRT_BIT) !== 0 ? "mrt" : "normal"]++;
          descriptors.add(slot);
          primitiveIds.add(slot*128+key.localPrimitive);
        }
        const row = (key.instanceSlot * GPU_FRAME_INSTANCE_STRIDE) / 4;
        check(
          row + GPU_FRAME_INSTANCE_STRIDE / 4 <= instanceWords.length,
          "Winner instance exceeds frozen input"
        );
        // frame.geometry.instances is the actual packed 64-byte HotFrameInstance,
        // not the cold EEngineInstanceRecord (which has material_handle at 4).
        const rawMaterialAndBin = instanceWords[row + GPU_FRAME_INSTANCE_OFFSETS.materialAndBin / 4];
        const materialSlot = rawMaterialAndBin & 0xffff;
        const material = sourceBySlot.get(materialSlot);
        check(material !== undefined, "Winner refers to unpublished native material");
        counts.set(material, (counts.get(material) ?? 0) + 1);
        const actual = [0, 1, 2].map((channel) =>
          decodeFloat16(hdr[(y * current.pitch) / 2 + x * 4 + channel])
        );
        check(actual.every(Number.isFinite), "Native production HDR is not finite");
        if (!material.is_unlit) {
          check(
            actual.every((value) => value >= 0),
            "Lit winner has negative radiance"
          );
          if (actual.some((value) => value > 0)) {
            radianceCounts.set(material, (radianceCounts.get(material) ?? 0) + 1);
          }
          continue;
        }
        const tint = material.appearance_definition
          ? Array.from(material.appearance_inputs.get("tint"))
          : [material.diffuse_color.r, material.diffuse_color.g, material.diffuse_color.b];
        const expected = convert(tint);
        for (let channel = 0; channel < 3; channel++) {
          const error = Math.abs(actual[channel] - expected[channel]);
          maximumError = Math.max(maximumError, error);
          check(error < 0.002, `Native production color differs: ${actual[channel]} vs ${expected[channel]} `+
            JSON.stringify({x,y,channel,instanceSlot:key.instanceSlot,rawMaterialAndBin,materialSlot,tint,actual,expected}));
        }
      }
    }
    check(
      requiredMaterials.every((index) =>
        index === 1 && !alphaVisible
          ? (counts.get(materials[index]) ?? 0) === 0
          : (counts.get(materials[index]) ?? 0) > 20
      ),
      `Every native program/material must have actual winners: ${materials.map((material) => counts.get(material) ?? 0)}; completion=${completion}; instance=${instanceWords.slice(0, 80)}`
    );
    check(
      requiredMaterials
        .filter((index) => !materials[index].is_unlit)
        .every((index) => (radianceCounts.get(materials[index]) ?? 0) > 0),
      `Lit materials must retain radiance on at least one winner each: ${materials.map((material) => radianceCounts.get(material) ?? 0)}`
    );
    hdrSnapshot = hdr.slice();
    const selectedClusters = completion[VIEW_GEOMETRY_CONTROL_OFFSETS.selectedClusters / 4];
    const preparedVertices = completion[VIEW_GEOMETRY_CONTROL_OFFSETS.transformedVertices / 4];
    const preparedTriangles = completion[VIEW_GEOMETRY_CONTROL_OFFSETS.emittedTriangles / 4];
    mapped.forEach((buffer) => buffer.unmap());
    return {
      visiblePixels: [...counts.values()].reduce((a, b) => a + b, 0),
      maximumError,
      ...(geometryCurrent ? {frozenResidentIdentity:{descriptors:descriptors.size,
        primitives:primitiveIds.size, routePixels}} : {}),
      selectedClusters,
      packetBytes: execution.capacity.payloadBytes,
      preparedVertices,
      preparedTriangles,
      programs: new Set(runtime.nativeMaterials.publication.entries.map((entry) => entry.programIndex)).size,
      bins: runtime.nativeMaterials.publication.bins.length,
      bindingSets: new Set(runtime.nativeMaterials.publication.bins.map((bin) => bin.bindingSet)).size
    };
  };
  try {
    if (productGeometry === "multi") {
      const independentGeometry = new Geometry(geometry.snapshot());
      for (let index = 1; index < meshes.length; index += 2) meshes[index].geometry = independentGeometry;
    }
    phase("prepare");
    await renderer.prepare(scene);
    phase("prepared");
    if (productGeometry === "multi") {
      growthRuntime = renderer._modelResidency.products;
      queryProducts.push(...renderer._publications.get(scene).products);
      queryStreaming = renderer._modelResidency.streaming;
      const borrowed = queryProducts[0].sourceForStreaming();
      growthSource = () => ({
        descriptor: borrowed.descriptor,
        readPage: (pageId, signal) => borrowed.readPage(pageId, signal),
        release() {}
      });
    }
    await tick();
    const first = await inspect();
    phase("first inspected");
    if (frontendClosure || geometryCurrent) {
      let exactProducts, pcssExactProducts;
      if (frontendClosure) {
      const { createNativeSurfaceCounterfactual } = await import("./native-surface-counterfactual.mjs");
      counterfactual = await createNativeSurfaceCounterfactual(renderer, scene);
      await tick();
      exactProducts = await counterfactual.compare();
      camera.position.x += 0.1;
      camera.update();
      await tick();
      exactProducts.push(...(await counterfactual.compare()));
      await counterfactual.destroy();
      counterfactual = null;
      renderer.setVsmSettings({ filterMode: "soft-pcss" });
      await tick();
      counterfactual = await createNativeSurfaceCounterfactual(renderer, scene);
      await tick();
      pcssExactProducts = await counterfactual.compare();
      await counterfactual.destroy();
      counterfactual = null;
      } else {
        // The old inline transport/temporal reference imports a retired
        // nativeTemporalSeedWgsl. Leave that historical test untouched; the
        // current geometry product instead exercises the real renderer.
        camera.position.x += 0.1;
        camera.update();
        renderer.setVsmSettings({ filterMode: "soft-pcss" });
        await tick();
      }
      renderer.worldStates.get(scene).generation.invalidate();
      await tick();
      const shadow = await inspectVsm();
      const physical = await inspect();
      materials[4].roughness_factor = 0.27;
      await tick();
      const edited = await inspect();
      camera.position.x += 0.2;
      camera.update();
      await tick();
      const moved = await inspect();
      const originalNear = camera.near;
      camera.near = 6.4;
      camera.update();
      await tick();
      const nearClip = await inspect(true, [0, 3, 4]);
      check(nearClip.visiblePixels > 100 && nearClip.visiblePixels < moved.visiblePixels,
        "native frontend near-plane fixture must clip real source triangles");
      camera.near = originalNear;
      camera.update();
      await tick();
      const before = { frame: renderer.frame_count, seed: renderer._defaultViewState.seed.readIndex };
      fail = true;
      let aborted = false;
      try {
        await tick();
      } catch (error) {
        aborted = String(error).includes("injected native production abort");
      }
      fail = false;
      check(
        aborted &&
          renderer.frame_count === before.frame &&
          renderer._defaultViewState.seed.readIndex === before.seed,
        "aborted early Seed does not publish or advance the frame"
      );
      await tick();
      const retried = await inspect();
      renderer.resize(193, 129);
      camera.aspect = 193 / 129;
      camera.update();
      await tick();
      const resized = await inspect();
      return {
        passed: true,
        actualRenderer: true,
        first,
        shadow,
        physical,
        edited,
        moved,
        retried,
        resized,
        ...(geometryCurrent ? {
          geometryCurrent:true,
          omittedHistoricalCounterfactual:"retired inline transport/temporal nativeTemporalSeedWgsl; not a geometry or quality PASS"
        } : {exactProducts,pcssExactProducts}),
        nearClip,
        abortRetainedSeed: true,
        errors
      };
    }
    if (filterPerformance) {
      renderer.resize(1920, 1080);
      camera.aspect = 1920 / 1080;
      await tick();
      await inspect();
      const { compareNativeVsmFilters } = await import("./vsm-native-filter-performance.mjs");
      return await compareNativeVsmFilters(
        device,
        actualFrame,
        renderer.graphics.render_world.runtime(scene).nativeMaterials.active.sources,
        renderer.graphics.appearance_programs
      );
    }
    if (productGeometry === "multi") {
      const world = renderer.graphics.render_world.runtime(scene);
      // Exercise actual scheduler IO/staging and ordinary frame publication.
      // No independent page loader or test-only vertex/index mesh is supplied.
      for (const product of queryProducts) {
        queryStreaming.requestQueryCoverage(product);
      }
      await queryStreaming.scheduler.drainReads();
      await queryStreaming.consumeCompleted(renderer.frame_count, performance.now());
      await tick();
      for (const product of queryProducts) {
        check(
          product.queryCoveragePages().every((page) => product.pageLocation(page) !== undefined),
          "Scheduled query coverage did not reach the ordinary frame publication"
        );
      }
      // GI world source/fence behavior belongs to the GI world oracles;
      // this raster oracle retains full query-page streaming.
      await tick();
    }
    const initialization = renderer.initializationEvidence(scene);
    check(
      initialization.firstSubmittedAtMs !== null &&
        initialization.firstCompletedAtMs >= initialization.firstSubmittedAtMs,
      "Initialization must observe the real first completed frame"
    );
    check(
      initialization.firstGraphLowerMs >= 0 &&
        initialization.firstEncodeMs >= 0 &&
        initialization.firstFinishMs >= 0 &&
        initialization.firstSubmitMs >= 0,
      "Initialization CPU stages are missing"
    );
    check(
      initialization.pipelines.concurrency === pipelineCompilationConcurrency() &&
        initialization.pipelines.active === 0 &&
        initialization.pipelines.queued === 0,
      "First-frame pipeline preparation is incomplete"
    );
    // Query coverage admission advances ordinary frames. In a steady frame VSM
    // correctly keeps its valid pages and emits no caster work. Request a real
    // VSM generation rebuild before asserting the transient caster producer.
    renderer.worldStates.get(scene).generation.invalidate();
    await tick();
    const vsm = await inspectVsm();
    phase("VSM inspected");
    const beforePreparationFailure = {
      frame: renderer.frame_count,
      publication: renderer.graphics.render_world.runtime(scene).nativeMaterials.active,
      temporal: renderer._defaultViewState.nativeTaa.readIndex,
      seed: renderer._defaultViewState.seed.readIndex,
      ao: renderer._defaultViewState.aoKey
    };
    const createComputeAsync = device.createComputePipelineAsync.bind(device);
    let rejectedPreparationJobs = 0;
    device.createComputePipelineAsync = (descriptor) => {
      if (descriptor.label === "XeGTAO/Main directional") {
        rejectedPreparationJobs++;
        return Promise.reject(new Error("injected candidate pipeline failure"));
      }
      return createComputeAsync(descriptor);
    };
    renderer.setAmbientOcclusionSettings({ mode: "directional" });
    let preparationFailed = false;
    try {
      const deadline = performance.now() + 10_000;
      while (!preparationFailed && performance.now() < deadline) {
        try {
          renderer.render(scene, camera);
        } catch (error) {
          check(
            error.message === "injected candidate pipeline failure",
            `Unexpected preparation failure: ${error.message}`
          );
          preparationFailed = true;
        }
        check(
          renderer.frame_count === beforePreparationFailure.frame &&
            renderer._defaultViewState.nativeTaa.readIndex === beforePreparationFailure.temporal &&
            renderer._defaultViewState.seed.readIndex === beforePreparationFailure.seed &&
            renderer._defaultViewState.aoKey === beforePreparationFailure.ao &&
            renderer.graphics.render_world.runtime(scene).nativeMaterials.active ===
              beforePreparationFailure.publication,
          "Pending/failed pipeline preparation advanced committed frame state"
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      check(
        preparationFailed && rejectedPreparationJobs === 1,
        "Candidate failure was hidden or implicitly retried"
      );
      try {
        renderer.render(scene, camera);
        throw new Error("Preparation error disappeared without retry");
      } catch (error) {
        check(error.message === "injected candidate pipeline failure", error.message);
      }
    } finally {
      device.createComputePipelineAsync = createComputeAsync;
    }
    renderer.retryPipelinePreparation(scene);
    await tick();
    check(
      renderer.frame_count === beforePreparationFailure.frame + 1,
      "Explicit pipeline retry did not submit exactly one frame"
    );
    renderer.setAmbientOcclusionSettings({ mode: "fast" });
    await tick();
    materials[4].clearcoat_factor = 0;
    materials[4].is_unlit = true;
    await tick();
    const unlitPublication = renderer.graphics.render_world.runtime(scene).nativeMaterials;
    check(!unlitPublication.hasLit, "Native all-unlit publication retained lighting demand");
    check(
      !renderer._lastFrameGraph.program.products.includes("local-light-work"),
      "All-unlit frame generated local-light work from stale Scene classification"
    );
    check(
      renderer._defaultViewState.localLights.allocatedBytes === 0 &&
        renderer._defaultViewState.lighting.allocatedBytes === 0,
      "All-unlit replacement retained unused lighting frame pools"
    );
    await inspect();
    materials[4].is_unlit = false;
    materials[4].clearcoat_factor = 0.4;
    // Structural replacement is its own publication transaction. Isolate the
    // following frame abort from a valid, separately submitted replacement.
    await renderer.prepare(scene);
    materials[0].diffuse_color.r = 0.7;
    materials[2].appearance_inputs.set("tint", [0.8, 0.2, 0.1]);
    const publication = renderer.graphics.render_world.runtime(scene).nativeMaterials.active;
    fail = true;
    let aborted = false;
    for (let attempt = 0; attempt < 200 && !aborted; attempt++) {
      try {
        renderer.render(scene, camera);
      } catch (error) {
        check(
          error.message ===
            "RenderPass 'NativeSurface/native opaque' failed to execute: Error: injected native production abort",
          `Unexpected abort: ${error.message}`
        );
        aborted = true;
      }
      await device.queue.onSubmittedWorkDone();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    check(aborted, "Required production abort was not exercised");
    check(
      renderer.graphics.render_world.runtime(scene).nativeMaterials.active === publication,
      "Aborted frame published native candidate"
    );
    fail = false;
    await tick();
    const retry = await inspect();
    check(
      renderer.graphics.render_world.runtime(scene).nativeMaterials.hasLit &&
        renderer._lastFrameGraph.program.products.includes("local-light-work"),
      "Lit retry failed to restore native lighting work"
    );
    await tick();
    const stable = await inspect();
    check(stable.preparedVertices === 0, "Resident pulling must not materialize transformed vertex scratch");
    check(
      stable.preparedTriangles > 0 && stable.selectedClusters > 0,
      "Resident indexed pulling must emit real source triangles for the independently checked material winners"
    );
    renderer.temporal_jitter_enabled = false;
    const fsrBeforeGeometryComparison = renderer.fsr3_enabled;
    renderer.fsr3_enabled = false;
    const aoBeforeGeometryComparison = renderer.ambientOcclusionSettings;
    renderer.setAmbientOcclusionSettings({ mode: "directional" });
    await tick();
    const fixedGeometry = await inspect();
    if (growthRuntime) {
      // Exercise real cached Visibility, Surface and VSM consumers in the same
      // frame as bank/header replacement. An aborted frame must retain the old
      // identities; a retry must use a new binding epoch without changing pixels.
      const binding = growthRuntime.bindings();
      const pool = GeometryProductBytePool.retain(
        device,
        selectGeometryProductResidencyProfileV1(device.limits)
      );
      const originalBanks = binding.banks;
      const originalMetadata = binding.metadata;
      const originalEpoch = binding.bindingEpoch;
      const expected = hdrSnapshot.slice();
      const compare = (observed, label) => {
        check(
          observed.visiblePixels === fixedGeometry.visiblePixels,
          `${label} changed MASK/opaque coverage`
        );
        let maximumError = 0;
        for (let i = 0; i < expected.length; i++) {
          maximumError = Math.max(
            maximumError,
            Math.abs(decodeFloat16(expected[i]) - decodeFloat16(hdrSnapshot[i]))
          );
        }
        check(maximumError <= 0.002, `${label} changed native HDR: ${maximumError}`);
        return maximumError;
      };
      try {
        pool.requestGrowth(Math.ceil((pool.bankBytes * 1.5) / 16) * 16);
        fail = true;
        let aborted = false;
        try {
          await tick();
        } catch (error) {
          check(
            error.message.includes("injected native production abort"),
            `Unexpected growth failure: ${error}`
          );
          aborted = true;
        } finally {
          fail = false;
        }
        check(aborted, "Bank growth abort was not exercised");
        check(
          binding.banks === originalBanks && binding.bindingEpoch === originalEpoch,
          "Aborted bank growth published its candidate"
        );
        renderer.worldStates.get(scene).generation.invalidate();
        await tick();
        const bank = await inspect();
        check(
          binding.banks !== originalBanks && binding.bindingEpoch !== originalEpoch,
          "Bank growth failed to replace production bindings"
        );
        const bankMaximumError = compare(bank, "Bank growth");
        const bankVsm = await inspectVsm();
        check(bankVsm.contentValidPages > 0, "Bank growth lost VSM caster output");

        // Target the actual capacity boundary, not a retired two-slot fixture.
        // IO resumes after an ordinary Renderer frame copies the new layout.
        const pending = growthRuntime.load(growthSource(), { productTableSlot: growthRuntime.slotCapacity });
        const growthDeadline = performance.now() + 30_000;
        while (!growthRuntime.evidence().capacityPending) {
          check(performance.now() < growthDeadline, "Metadata capacity request timed out");
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        renderer.worldStates.get(scene).generation.invalidate();
        await tick();
        const extra = await pending;
        check(binding.metadata !== originalMetadata, "Metadata growth did not change the production heap");
        const metadata = await inspect();
        const metadataMaximumError = compare(metadata, "Metadata growth");
        const metadataVsm = await inspectVsm();
        check(metadataVsm.contentValidPages > 0, "Metadata relocation lost VSM caster output");
        geometryGrowth = {
          actualRenderer: true,
          abortRetainedEpoch: true,
          bankMaximumError,
          metadataMaximumError,
          bankVsm,
          metadataVsm,
          peak: geometryProductGpuBudgetEvidence(device)
        };
        await growthRuntime.release(extra.productTableSlot, extra.productGeneration);
      } finally {
        pool.releaseOwner();
      }
    }
    if (productGeometry) {
      // Independent source-raster coverage and nonzero HZB recovery live in
      // view-geometry-coverage-gpu.mjs, with the new View execution owner.
      // Exercise the internal GPU Scene patch seam, outside render-world's
      // queued patch accounting. VSM must observe its committed publication.
      await tick(); // Settle the restored authored transform's previous sample.
      const runtime = renderer.graphics.render_world.runtime(scene);
      const generation = renderer.worldStates.get(scene).generation.currentGeneration;
      const snapshot = renderer._vsmDepthBounds.snapshots;
      const directOriginal = Float32Array.from(meshes[0].worldMatrix);
      const moved = directOriginal.slice();
      moved[12] += 0.02;
      const patch = GPUCommandContext.create(renderer.graphics, "GraphicsContext/one-shot-maintenance");
      renderer.graphics.gpu_scene.patch(
        runtime.instanceHandle,
        {
          frameId: renderer.frame_count,
          transforms: { indices: new Uint32Array([0]), transforms: moved }
        },
        patch
      );
      patch.finish();
      await patch.gpuDone;
      await tick();
      await inspect();
      check(
        renderer.worldStates.get(scene).generation.currentGeneration === generation,
        "direct patch must retain projection epoch"
      );
      const copy = device.createBuffer({
        size: snapshot.size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      buffers.push(copy);
      const read = device.createCommandEncoder();
      read.copyBufferToBuffer(snapshot, 0, copy, 0, copy.size);
      device.queue.submit([read.finish()]);
      await copy.mapAsync(GPUMapMode.READ);
      const translationWord = (GPU_INSTANCE_RECORD_OFFSETS.current_affine + 12) / 4;
      const snapshotTranslation = new Float32Array(copy.getMappedRange())[translationWord];
      check(
        snapshotTranslation === moved[12],
        `direct patch did not update VSM caster snapshot: expected=${moved[12]}, actual=${snapshotTranslation}, sameWorld=${renderer.graphics.render_world.runtime(scene) === runtime}, patch=${JSON.stringify(renderer.graphics.gpu_scene.evidence().lastPatch)}`
      );
      copy.unmap();
      const restore = GPUCommandContext.create(renderer.graphics, "GraphicsContext/one-shot-maintenance");
      renderer.graphics.gpu_scene.patch(
        runtime.instanceHandle,
        {
          frameId: renderer.frame_count,
          transforms: { indices: new Uint32Array([0]), transforms: directOriginal }
        },
        restore
      );
      restore.finish();
      await restore.gpuDone;
      await tick();
      await inspect();
    }
    const originalNear = camera.near;
    camera.near = 6.4;
    camera.update();
    await tick();
    // Front-only faces can be wholly clipped in this camera. Require exposed
    // side faces, the two-sided instance and the mirrored PBR/normal-map instance;
    // every ordinary lifecycle frame above/below still requires all programs.
    const nearClip = await inspect(true, [0, 3, 4]);
    check(
      nearClip.visiblePixels > 100 && nearClip.visiblePixels < fixedGeometry.visiblePixels,
      "Near-plane fixture did not clip real source triangles"
    );
    camera.near = originalNear;
    camera.update();
    renderer.fsr3_enabled = fsrBeforeGeometryComparison;
    renderer.setAmbientOcclusionSettings(aoBeforeGeometryComparison);
    renderer.temporal_jitter_enabled = true;
    check(first.bindingSets > 1, "Production must exercise multiple complete physical BindingSets");
    materials[1].alpha_cutoff = 0.5;
    await tick();
    const alphaRejected = await inspect(false);
    materials[1].alpha_cutoff = 0.2;
    await tick();
    const alphaRestored = await inspect();
    renderer.resize(512, 256);
    camera.aspect = 2;
    await tick();
    const resized = await inspect();
    camera.position.set(0.25, 0.5, 7);
    camera.lookAt({ x: 0, y: 0.5, z: 0 });
    await tick();
    const moved = await inspect();
    renderer.invalidateTemporalHistory();
    check(
      !renderer._defaultViewState.temporal.histories.state("identity").readValid,
      "Explicit camera cut kept identity history valid"
    );
    await tick();
    check(
      !renderer._defaultViewState.seed.inputHistoryValid,
      "Camera-cut frame consumed stale native identity"
    );
    const cameraCut = await inspect();
    await tick();
    check(
      renderer._defaultViewState.seed.inputHistoryValid,
      "Settled retry did not restore native Temporal identity"
    );
    check(
      renderer._defaultViewState.temporalPolicy === "native",
      "Actual 1:1 Renderer missed Native Temporal"
    );
    const nativePolicyGeneration = renderer._defaultViewState.nativeTaa.generation;
    renderer.setResolutionScale(0.75);
    await tick();
    check(
      renderer._defaultViewState.temporalPolicy === "upscale" &&
        renderer._defaultViewState.nativeTaa.histories !== null &&
        renderer._defaultViewState.nativeTaa.generation > nativePolicyGeneration,
      "Actual upscale frame did not transition unified NativeTaa/TSR domain cleanly"
    );
    check(!("_nativeTemporal" in renderer), "Retired Native owner survived unification");
    const upscalePolicyGeneration = renderer._defaultViewState.nativeTaa.generation;
    const upscaled = await inspect();
    renderer.setResolutionScale(1);
    await tick();
    check(
      renderer._defaultViewState.temporalPolicy === "native",
      "Native policy was not restored after upscale"
    );
    check(
      renderer._defaultViewState.nativeTaa.generation > upscalePolicyGeneration &&
        renderer._defaultViewState.nativeTaa.policy === "native-taa",
      "Native return reused upscale histories"
    );
    const nativeGraph = renderer._lastFrameGraph.compiled.dump();
    check(
      nativeGraph.passes.some((p) => p.name === "Temporal/NativeTaa reconstruct" && !p.culled),
      "Native AA lost Temporal/NativeTaa reconstruct"
    );
    check(
      !nativeGraph.passes.some((p) => p.name.startsWith("FSR3/") && !p.culled),
      "Native AA retained multi-pass FSR3"
    );
    check(
      !nativeGraph.passes.some((p) => p.name === "Temporal/Seed classification" && !p.culled),
      "Native AA inline classification retained standalone Seed classification"
    );
    check(
      !nativeGraph.passes.some((p) => p.name.startsWith("Native Temporal V2/")),
      "Retired Native graph survived"
    );
    renderer.fsr3_enabled = false;
    await tick();
    check(
      renderer._defaultViewState.temporalPolicy === "bypass" &&
        !renderer._defaultViewState.temporal.histories.state("color").valid,
      "Bypass published phantom color history"
    );
    check(
      renderer._defaultViewState.nativeTaa.histories === null,
      "Bypass retained active color domains"
    );
    check(
      !renderer._lastFrameGraph.compiled.dump().passes.some((p) => p.name === "Temporal/Seed classification"),
      "Bypass generated an unused classifier"
    );
    renderer.render_debug_view = RenderDebugView.Reactive;
    await tick();
    check(
      renderer._lastFrameGraph.compiled.dump().passes.some((p) => p.name === "Temporal/Seed classification"),
      "Bypass debug lost its demanded classification"
    );
    renderer.render_debug_view = RenderDebugView.None;
    renderer.fsr3_enabled = true;
    await tick();
    check(
      renderer._defaultViewState.temporalPolicy === "native" &&
        renderer._defaultViewState.nativeTaa.readIndex === renderer._defaultViewState.seed.readIndex,
      "AA return misaligned Seed/color roles"
    );
    const nativeRestored = await inspect();
    renderer.render_debug_view = RenderDebugView.Velocity;
    await tick();
    check(
      renderer._lastFrameGraph.compiled.dump().passes.some((p) => p.name === "Temporal/Seed classification"),
      "Native debug lost its demanded classification"
    );
    renderer.render_debug_view = RenderDebugView.None;
    const sceneRuntimeBeforeEmpty = renderer._defaultViewState.historyRuntime;
    const nativeBeforeEmpty = renderer._defaultViewState.nativeTaa.histories;
    const roleBeforeEmpty = renderer._defaultViewState.nativeTaa.readIndex;
    const submitBeforeEmpty = renderer._frameCoordinator.submitFrame;
    renderer._frameCoordinator.submitFrame = () => {
      throw new Error("injected empty replacement abort");
    };
    try {
      let rejected = false;
      const empty = new Scene();
      const deadline = performance.now() + 60_000;
      while (!rejected && performance.now() < deadline) {
        try {
          renderer.render(empty, camera);
        } catch (error) {
          check(
            error.message.includes("injected empty replacement abort"),
            `Unexpected empty abort: ${error.message}`
          );
          rejected = true;
        }
        if (!rejected) {
          await device.queue.onSubmittedWorkDone();
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      check(rejected, "Empty replacement abort was not exercised");
    } finally {
      renderer._frameCoordinator.submitFrame = submitBeforeEmpty;
    }
    check(
      renderer._defaultViewState.historyRuntime === sceneRuntimeBeforeEmpty &&
        renderer._defaultViewState.nativeTaa.histories === nativeBeforeEmpty &&
        renderer._defaultViewState.nativeTaa.readIndex === roleBeforeEmpty,
      "Failed empty replacement retired the committed scene"
    );
    await tick(new Scene());
    check(
      renderer._defaultViewState.temporalPolicy === null &&
        renderer._defaultViewState.nativeTaa.histories === null,
      "Empty scene retained active Temporal color domains"
    );
    check(
      renderer._defaultViewState.seed.allocatedBytes === 0 &&
        renderer._defaultViewState.surface.state === null &&
        renderer._defaultViewState.localLights.allocatedBytes === 0 &&
        renderer._defaultViewState.lighting.allocatedBytes === 0,
      "Empty replacement retained scene-dependent Final Pixel products"
    );
    await tick();
    check(
      !renderer._defaultViewState.seed.inputHistoryValid,
      "Scene return reused pre-empty identity history"
    );
    await tick();
    const restoredSeedIndex = renderer._defaultViewState.seed.readIndex;
    const restoredSeedBytes = renderer._defaultViewState.seed.allocatedBytes;
    const restoredReadIndex = renderer._defaultViewState.nativeTaa.readIndex;
    const restoredGeneration = renderer._defaultViewState.nativeTaa.generation;
    fail = true;
    let temporalAborted = false;
    try {
      renderer.render(scene, camera);
    } catch (error) {
      check(
        error.message.includes("injected native production abort"),
        `Unexpected native abort: ${error.message}`
      );
      temporalAborted = true;
    }
    fail = false;
    check(temporalAborted, "Native temporal abort was not exercised");
    check(
      renderer._defaultViewState.nativeTaa.readIndex === restoredReadIndex &&
        renderer._defaultViewState.nativeTaa.generation === restoredGeneration,
      "Aborted native frame advanced physical history"
    );
    check(
      renderer._defaultViewState.seed.readIndex === restoredSeedIndex &&
        renderer._defaultViewState.seed.allocatedBytes === restoredSeedBytes,
      "Aborted Native Seed advanced identity or changed its physical allocation"
    );
    await tick();
    await Promise.resolve();
    renderer.frameAdmissionProfile = "throughput";
    const burstBegin = renderer.frame_count;
    const sharedScratchBytes = () =>
      renderer.graphics.buffer_allocator_main.gpu_memory_usage +
      renderer.graphics.allocator_textures.gpu_memory_usage;
    const scratchBeforeBurst = sharedScratchBytes();
    for (let i = 0; i < 3; i++) {
      renderer.render(scene, camera);
      check(renderer.frame_count === burstBegin + i + 1, "Three-frame production burst deferred prematurely");
    }
    const burstAdmission = renderer.frameSubmissionEvidence();
    check(burstAdmission.inFlight === 3, "Production burst did not retain all three bounded slots");
    const scratchAfterBurst = sharedScratchBytes();
    check(
      scratchAfterBurst === scratchBeforeBurst,
      `Production burst duplicated shared scratch: ${scratchBeforeBurst} -> ${scratchAfterBurst}`
    );
    const deferredSeedIndex = renderer._defaultViewState.seed.readIndex;
    const deferredTemporalIndex = renderer._defaultViewState.nativeTaa.readIndex;
    const deferredTemporalJitter = renderer._defaultViewState.nativeTaa.jitterEvidence();
    renderer.render(scene, camera);
    check(renderer.frame_count === burstBegin + 3, "Fourth production frame bypassed bounded admission");
    check(
      renderer._defaultViewState.nativeTaa.readIndex === deferredTemporalIndex &&
        JSON.stringify(renderer._defaultViewState.nativeTaa.jitterEvidence()) ===
          JSON.stringify(deferredTemporalJitter),
      "Admission-deferred frame advanced native history/jitter"
    );
    check(
      renderer._defaultViewState.seed.readIndex === deferredSeedIndex,
      "Admission defer advanced Seed roles"
    );
    await device.queue.onSubmittedWorkDone();
    await Promise.resolve();
    await Promise.resolve();
    check(
      renderer.frameSubmissionEvidence().inFlight === 0,
      "Production frame fences did not release admission"
    );
    const burst = await inspect();
    renderer.frameAdmissionProfile = "latency";
    const featureCombinations = [];
    for (const [shadow, ao, bloom, scale] of [
      [false, false, false, 1],
      [true, true, true, 1],
      [false, true, false, 0.73],
      [true, false, true, 0.73]
    ]) {
      renderer.shadowVisibilityEnabled = shadow;
      renderer.setAmbientOcclusionSettings({ enabled: ao });
      renderer.bloom_enabled = bloom;
      renderer.setResolutionScale(scale);
      await tick();
      const dump = renderer._lastFrameGraph.compiled.dump();
      const stages = renderer._lastFrameGraph.program.stages;
      check(stages.includes("vsm") === shadow, "Feature graph ignored VSM demand");
      check(stages.includes("contact-ao") === ao, "Feature graph ignored AO demand");
      check(dump.passes.some((p) => /Bloom\//.test(p.name)) === bloom, "Feature graph ignored Bloom demand");
      check(
        renderer._defaultViewState.temporalPolicy === (scale === 1 ? "native" : "upscale"),
        "Noninteger domain used wrong Temporal owner"
      );
      const activeTemporalOwner = renderer._defaultViewState.nativeTaa;
      check(
        renderer._defaultViewState.seed.readIndex === activeTemporalOwner.readIndex,
        "Feature combination published divergent Temporal roles"
      );
      featureCombinations.push({ shadow, ao, bloom, scale, passes: dump.passes.map((p) => p.name) });
    }
    renderer.shadowVisibilityEnabled = true;
    renderer.setAmbientOcclusionSettings({ enabled: true });
    renderer.bloom_enabled = true;
    renderer.setResolutionScale(1);
    for (const [debugView, expectsClassifier] of [
      [RenderDebugView.HistoryValidity, true],
      [RenderDebugView.MaterialId, false]
    ]) {
      renderer.render_debug_view = debugView;
      await tick();
      check(
        renderer._lastFrameGraph.program.stages.includes("temporal-classification") === expectsClassifier,
        "Identity debug added an unused classifier or lost validity"
      );
    }
    renderer.render_debug_view = RenderDebugView.None;
    for (const debugView of ["visibility", "clip-level", "page-state", "none"]) {
      renderer.setVsmSettings({ debugView });
      await tick();
      check(
        !renderer._lastFrameGraph.compiled.dump().passes.some((p) => /Shadow Resolve/.test(p.name)),
        "Shadow debug restored standalone receiver reconstruction"
      );
    }
    const filterTransitions = [];
    const filterReadback = device.createBuffer({
      size: VSM_PROJECTION_CONSTANT_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    buffers.push(filterReadback);
    for (const [filterMode, temporal, radius] of [
      ["stable-pcf", true, 1.5],
      ["soft-pcss", true, 1.5],
      ["point", true, 1.5],
      ["stable-pcf", false, 1.5],
      ["soft-pcss", false, 1.5]
    ]) {
      renderer.setVsmSettings({ ...VSM_DEFAULT_SETTINGS, filterMode, filterRadiusTexels: radius });
      renderer.fsr3_enabled = temporal;
      await tick();
      const encoder = device.createCommandEncoder({ label: "oracle/VSM filter publication" });
      encoder.copyBufferToBuffer(
        renderer._vsm.pageConstants,
        0,
        filterReadback,
        0,
        VSM_PROJECTION_CONSTANT_BYTES
      );
      device.queue.submit([encoder.finish()]);
      await filterReadback.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(filterReadback.getMappedRange()),
        floats = new Float32Array(words.buffer);
      const effectiveMode = effectiveVsmFilterMode(renderer.vsmSettings);
      const publication = renderer.graphics.render_world.runtime(scene).nativeMaterials.active.publication;
      for (const program of new Set(publication.bins.map((bin) => bin.programIndex))) {
        const source = publication.descriptor(program).source;
        const begin = source.indexOf("fn vsm_sample_query(");
        if (begin < 0) continue;
        const body = source.slice(begin, source.indexOf("var<private> vsm_visibility_qualified", begin));
        check(!body.includes("vsm_constants.control.z"), "Native filter remained runtime dynamic");
        check(
          body.includes("vsm_search_for_blockers") === (effectiveMode === "soft-pcss"),
          "Wrong native filter publication"
        );
      }
      check(
        words[VSM_CONTROL_WORD + 2] === VSM_FILTER_MODES[effectiveMode],
        "Cached graph retained the old VSM filter mode"
      );
      check(
        floats[VSM_PARAMETERS_WORD] === 1 && floats[VSM_PARAMETERS_WORD + 1] === 1,
        "Actual filter publication lost default bias"
      );
      const directory = actualFrame.lightingEntries.find((entry) => entry.binding === 2).resource.buffer;
      const allocation = renderer._defaultViewState.lighting.allocations.find(
        (value) => value.buffer === directory
      );
      check(allocation, "Actual Native did not consume the current lighting container");
      check(allocation.plan.filterNoiseBytes === 0, "Retired noise segment unexpectedly allocated bytes");
      filterTransitions.push({
        filterMode,
        effectiveMode,
        radius,
        temporal,
        temporalEnabled: words[VSM_CONTROL_WORD + 3],
        noiseBytes: allocation.plan.filterNoiseBytes
      });
      filterReadback.unmap();
    }
    // Small diagnostic cost sample, not the large-scene acceptance matrix.
    beginRendererCapture(renderer, 16);
    for (let i = 0; i < 16; i++) {
      await tick();
    }
    const timingCapture = await finishRendererCapture(renderer),
      timingProfiles = timingCapture.frames;
    check(
      timingProfiles.length === 16 &&
        timingProfiles.every(
          (frame) => frame.outcome === "submitted" && nativeScopeSummary(renderer.devtools, frame).complete
        ),
      "Incomplete native diagnostic timestamps"
    );
    check(
      timingProfiles.every(
        (frame) => nativeScopeSummary(renderer.devtools, frame).stageScopeSumMs.surface !== undefined
      ),
      "Native Surface physical scope association missing"
    );
    check(
      timingProfiles.every(
        (frame) =>
          frame.metrics.find((metric) => metric.metricId === "framegraph.cacheHit")?.value === 1 &&
          frame.metrics.find((metric) => metric.metricId === "framegraph.cacheMiss")?.value === 0
      ),
      "Stable production FrameGraph rebuilt"
    );
    const scopeById = new Map(timingCapture.catalogs.scopes.map((scope) => [scope.id, scope]));
    const nativeTimings = (frame) =>
      frame.timings.filter((timing) => scopeById.get(timing.scopeId).domain === "gpu");
    const localEpochOwner = renderer._defaultViewState.localLights;
    check(localEpochOwner.allocatedBytes > 0, "Production Lighting owner has no frame products");
    const passLabels = [
      ...new Set(
        timingProfiles.flatMap((frame) =>
          nativeTimings(frame).map((timing) => scopeById.get(timing.scopeId).name)
        )
      )
    ];
    const diagnosticPassMs = Object.fromEntries(
      passLabels.map((label) => {
        const values = timingProfiles
          .map((p) =>
            nativeTimings(p)
              .filter((timing) => scopeById.get(timing.scopeId).name === label)
              .reduce((sum, s) => sum + s.durationMs, 0)
          )
          .sort((a, b) => a - b);
        return [
          label,
          { samples: values.length, median: values[8], minimum: values[0], maximum: values[15] }
        ];
      })
    );
    const dump = renderer.mainFrameGraphEvidence();
    check(
      JSON.stringify(dump).includes("NativeSurface/GBuffer") ||
        JSON.stringify(dump).includes("NativeSurface/native opaque"),
      "Production FrameProgram did not use NativeSurface"
    );
    check(
      !JSON.stringify(dump).match(
        /SurfaceWork|closure cache|six.signal|reconstruct bank|LightCluster|light-cluster/i
      ),
      "Retired Surface is in the production graph"
    );
    await device.queue.onSubmittedWorkDone();
    check(errors.length === 0, `Production WebGPU errors: ${errors.join(" | ")}`);
    const alternateScene = new Scene();
    alternateScene.add(
      ...meshes.map((mesh, index) =>
        Mesh.from(geometry, materials[index], Float32Array.from(mesh.worldMatrix))
      )
    );
    const alternateLight = new PointLight();
    alternateLight.position.set(0, 2, 4);
    alternateLight.distance = 15;
    alternateScene.add(alternateLight);

    await renderer.prepare(alternateScene);
    await tick(alternateScene);
    check(
      actualFrame.lightingEntries[0].resource.buffer ===
        renderer._environments.get(alternateScene).lights.buffer_data,
      "Scene switch retained the previous LightDatabase"
    );
    await tick();
    check(
      actualFrame.lightingEntries[0].resource.buffer === renderer._environments.get(scene).lights.buffer_data,
      "Scene switch back retained alternate Lighting"
    );
    await renderer.releaseScene(alternateScene);
    device.destroy();
    await device.lost;
    renderer = await renderer.recoverAfterDeviceLoss();
    check(localEpochOwner.allocatedBytes === 0, "Old epoch retained LocalLightWork allocations");
    device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    instrument();
    await tick();
    const recovered = await inspect();
    if (authoredEnvironment) {
      const owner = renderer._environments.get(scene).lights.authoredIbl;
      const entries = actualFrame.lightingEntries;
      for (const [binding, resource] of [
        [5, owner.views.diffuse],
        [6, owner.views.specular],
        [7, owner.views.dfg],
        [15, owner.sampler]
      ]) {
        check(
          entries.find((entry) => entry.binding === binding)?.resource === resource,
          `Actual Native binding ${binding} did not consume the recovered authored IBL publication`
        );
      }
    }
    if (productGeometry === "multi") {
      const streaming = renderer.geometryStreamingEvidence(scene);
      check(streaming.products.length === queryProducts.length, "Recovery dropped an active Product");
      check(
        new Set(streaming.products.map((product) => product.productGeneration)).size === queryProducts.length,
        "Recovery aliased Product generations"
      );
    }
    check(renderer.geometryStreamingError() === null, "Production streaming error is observable");
    check(renderer.deviceEpoch === 2, "Production recovery did not advance the device epoch");
    const ledger = renderer.graphics.resource_accounting;
    const nativeScratchOwners = ["NativeSurface", "NativeExecutionBins"];
    const nativeOwners = [
      ...nativeScratchOwners,
      "ViewGeometryExecution",
      "GpuNativeMaterialPublication",
      "LocalLightWork",
      "FinalPixelLighting"
    ];
    const temporalOwners = ["NativeTemporalSeed", "NativeTaaRuntime"];
    const beforeDestroy = ledger.snapshot();
    check(
      nativeOwners.every((owner) => (beforeDestroy.owners[owner]?.buffer ?? 0) > 0),
      "Native resources are missing from physical accounting"
    );
    const memory = renderer.graphics.memoryEvidence();
    for (const [name, owner] of [
      ["NativeTemporalSeed", renderer._defaultViewState.seed],
      ["NativeTaaRuntime", renderer._defaultViewState.nativeTaa]
    ]) {
      const bytes = beforeDestroy.owners[name];
      check(
        (bytes?.texture ?? 0) + (bytes?.buffer ?? 0) === owner.allocatedBytes,
        `${name} omitted physical active/candidate/retiring allocations`
      );
    }
    check(!renderer._vsmShadowResolve, "Retired standalone Shadow owner survived production cutover");
    check(!("continuation" in actualFrame.publication), "Retired Sun continuation publication survived");
    const finalLightingBytes = renderer._defaultViewState.lighting.allocatedBytes;
    check(
      finalLightingBytes > 0 && memory.owners.finalPixelLighting.allocatedBytes === finalLightingBytes,
      "Final lighting container missing from physical memory evidence"
    );
    check(
      actualFrame.lightingEntries.some((entry) => entry.binding === 9),
      "Production Native omitted final lighting range contract"
    );
    const scratchBytes = nativeScratchOwners.reduce(
      (total, owner) =>
        total + (beforeDestroy.owners[owner]?.buffer ?? 0) + (beforeDestroy.owners[owner]?.texture ?? 0),
      0
    );
    check(
      memory.owners.nativeSurfaceScratch.allocatedBytes === scratchBytes,
      "Memory evidence omitted or double-counted native scratch"
    );
    const viewGeometryBytes = beforeDestroy.owners.ViewGeometryExecution;
    check(
      memory.owners.viewGeometry.allocatedBytes ===
        (viewGeometryBytes?.buffer ?? 0) + (viewGeometryBytes?.texture ?? 0),
      "Memory evidence omitted or double-counted View geometry"
    );
    if (productGeometry) {
      const productBytes = geometryProductGpuBudgetEvidence(device).totalBytes;
      check(
        productBytes > 0 &&
          memory.owners.geometryProducts.allocatedBytes === productBytes &&
          memory.allocatedBytes >= productBytes + scratchBytes,
        "Recovered Product allocations were omitted from Graphics memory"
      );
      await renderer.releaseScene(scene);
      const released = renderer.sourcePublicationEvidence();
      check(
        released.contents === 0 &&
          released.leases === 0 &&
          released.cachedContents === 0 &&
          released.sharedGeometryProducts === 0 &&
          released.sharedGeometryMetadataBytes === 0 &&
          released.products.active === 0 &&
          released.products.loading === 0 &&
          released.products.retiring === 0 &&
          released.products.dormant === 0 &&
          Object.values(released.products.metadataSections).every((section) => section.usedRecords === 0),
        "Recovered Scene unload retained Product content, cache eligibility or metadata references"
      );
      // Device-epoch bank/table capacity survives an empty world. The explicit
      // GPU allocation audit below still requires zero bytes after Renderer.destroy.
      await renderer.releaseScene(scene);
      const textures = renderer.graphics.texture_residency.evidence();
      check(
        textures.allocatedBytes === 0 &&
          textures.residentTextureCount === 0 &&
          textures.retiringTextureCount === 0,
        "Recovered Scene unload retained texture residency"
      );
    }
    check(coldImageImportCount === 0, "Cooked Renderer unexpectedly dispatched a cold image import");
    const textureEvidence = renderer.graphics.texture_residency.evidence();
    check(
      textureEvidence.schemaVersion === 8 &&
        textureEvidence.pendingTextureCount === 0 &&
        textureEvidence.quarantinedTextureCount === 0 &&
        (!textureEvidence.imageEncoding || textureEvidence.imageEncoding.busySlots === 0) &&
        textureEvidence.copyBytes === textureEvidence.uploadBytes &&
        textureEvidence.physicalCopyBytes >= textureEvidence.committedUploadBytes,
      "Image publication retained incomplete/quarantined work or lost copy accounting"
    );
    renderer.destroy();
    await device.queue.onSubmittedWorkDone();
    await Promise.resolve();
    await Promise.resolve();
    const afterDestroy = ledger.snapshot();
    check(
      [...nativeOwners, ...temporalOwners].every((owner) => afterDestroy.owners[owner] === undefined),
      "Native resource ledger leaked after fenced teardown"
    );
    for (const buffer of buffers) buffer.destroy();
    const audit = window.dungeonGpuAudit.snapshot();
    check(
      audit.unknownFormats.length === 0 && audit.bytes === 0,
      `Explicit GPU API allocations leaked after release: ${audit.bytes}; ${JSON.stringify(audit.resources.filter((r) => !r.destroyed && r.bytes > 0))}`
    );
    return {
      verdict: "passed",
      first,
      retry,
      stable,
      fixedGeometry,
      geometryGrowth,
      nearClip,
      viewGeometryPeakBytes,
      diagnosticPassMs,
      alphaRejected,
      alphaRestored,
      resized,
      moved,
      cameraCut,
      temporalPolicyTransitions: { upscaled, nativeRestored, abortRestored: true, deferRetained: true },
      featureCombinations,
      filterTransitions,
      physicalMemory: {
        peakBytes: audit.peakBytes,
        ownersAtPeak: audit.ownersAtPeak,
        releaseBytes: audit.bytes,
        scope: audit.scope
      },
      burstAdmission: {
        scratchBeforeBurst,
        scratchAfterBurst,
        capacity: burstAdmission.frameContextCapacity,
        inFlight: burstAdmission.inFlight,
        burst
      },
      recovered,
      vsm,
      scratchBytes,
      normalOrm: true,
      alpha: true,
      controlledDeviceRecovery: true,
      localLightSceneSwap: true,
      localLightEpochRetired: true,
      stableGraphCacheHits: timingProfiles.length,
      recoveredSceneRelease: Boolean(productGeometry),
      abortRetry: true,
      nativeLightingMutation: true,
      authoredEnvironment,
      actualRenderer: true,
      initialization,
      synchronousFramePipelineCreation: 0,
      pipelineFailureRetainedStateAndExplicitRetry: preparationFailed,
      coldImageImportCount,
      textureEvidence,
      productGeometry,
      queryPublication,
      limitations: [
        "Correctness closure only; no S3 P50/P95 or image acceptance",
        "Resident cooked geometry, no streamed VG acceptance"
      ]
    };
  } finally {
    globalThis.Worker = WorkerClass;
    await counterfactual?.destroy();
    renderer.destroy();
    await device.queue.onSubmittedWorkDone();
    buffers.forEach((buffer) => buffer.destroy());
    device.destroy();
  }
}

export async function runNativeSurfaceProductProductionGpuOracle(device) {
  return runNativeSurfaceProductionGpuOracle(device, true);
}

export const runNativeSurfaceFrontendProductionGpuOracle = (device) =>
  runNativeSurfaceProductionGpuOracle(device, false, false, false, true);

export const runCoreGvNativeCurrentGpuOracle = (device) =>
  runNativeSurfaceProductionGpuOracle(device, false, false, false, false, true);

export async function runNativeSurfaceAuthoredIblProductionGpuOracle(device) {
  return runNativeSurfaceProductionGpuOracle(device, false, true);
}

export async function runNativeSurfaceMultiProductProductionGpuOracle(device) {
  return runNativeSurfaceProductionGpuOracle(device, "multi");
}

export const runVsmFilterPerformanceGpuOracle = (device) =>
  runNativeSurfaceProductionGpuOracle(device, false, false, true);
