import {
  Renderer,
  Scene,
  PerspectiveCamera,
  Mesh,
  BoxGeometry,
  StandardMaterial,
  TransparencyMode,
  DrawSide,
  type View
} from "../../../engine/src/index.ts";
import {
  prepareRendererProfile,
  readDevToolsFrames,
  gpuFrameIntervals
} from "../../../engine/src/devtools.ts";
import { createWeatherScene, GALLERY_CAMERA } from "../../../examples/modules/weather-transparency/scene.ts";
import {
  createValidationController,
  attachGpuErrorCollection,
  ProductionGpuObserver,
  snapshotAdapterInfo
} from "../../harness/browser.ts";

// Uses the complete example producer and production Renderer, not an oracle shader.
const width = 1920,
  height = 1080;
const canvas = document.querySelector<HTMLCanvasElement>("#output")!;
const status = document.querySelector<HTMLPreElement>("#status")!;
const context = new OffscreenCanvas(width, height).getContext("webgpu")!;
const preview = canvas.getContext("2d")!;
let renderer: Renderer | undefined, observer: ProductionGpuObserver | undefined;
let world: ReturnType<typeof createWeatherScene> | undefined;
let target: GPUTexture | undefined, view: View | undefined;
let gpuErrors: ReturnType<typeof attachGpuErrorCollection> | undefined;
let intentionalLoss = false,
  disposed = false;
const samples: unknown[] = [];
const images: { name: string; png: string }[] = [];
const controller = createValidationController(
  { caseId: "transparency-environment", workloadId: "transparency-environment-v1" },
  async () => {
    if (!disposed) {
      gpuErrors?.remove();
      if (renderer && !renderer.deviceLost) await renderer.device.queue.onSubmittedWorkDone();
      view?.dispose();
      if (renderer && world && !renderer.deviceLost) await renderer.releaseScene(world.scene);
      target?.destroy();
      intentionalLoss = true;
      renderer?.destroy();
      // Owner destruction retires buffers/textures through completed submission promises.
      // Observe those continuations before counting retained API objects.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const remaining = allocations();
      check(
        remaining.buffers === 0 && remaining.textures.length === 0,
        "Fenced teardown retained explicit GPU allocations"
      );
      observer?.device.destroy();
      world?.scene.dispose();
      disposed = true;
    }
    return {
      disposed,
      allocations: allocations(),
      note: "Native API allocation sizes after fence continuations; not OS residency or driver memory"
    };
  }
);
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function progress(message: string) {
  status.textContent = message;
  console.info("M5", message);
}
function distribution(values: number[]) {
  check(values.length > 0 && values.every(Number.isFinite), "Missing finite timing samples");
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
    mean: sorted.reduce((a, b) => a + b, 0) / sorted.length
  };
}
function allocations() {
  const formats: Record<string, number> = {
    r8uint: 1,
    r8unorm: 1,
    rg8unorm: 2,
    rgba8unorm: 4,
    "rgba8unorm-srgb": 4,
    bgra8unorm: 4,
    "bgra8unorm-srgb": 4,
    r16float: 2,
    rg16float: 4,
    rgba16float: 8,
    r32float: 4,
    r32uint: 4,
    rg32uint: 8,
    rgba32uint: 16,
    rgba32float: 16,
    depth32float: 4,
    rg11b10ufloat: 4
  };
  let textureBytes = 0;
  const unknownFormats = new Set<string>();
  const textures = [...(observer?.liveTextures ?? [])].map((t) => {
    const bpp = formats[t.format];
    if (!bpp) unknownFormats.add(t.format);
    let bytes = 0;
    for (let mip = 0; mip < t.mipLevelCount; mip++)
      bytes +=
        Math.max(1, t.width >> mip) *
        Math.max(1, t.height >> mip) *
        (t.dimension === "3d" ? Math.max(1, t.depthOrArrayLayers >> mip) : t.depthOrArrayLayers) *
        (bpp ?? 0) *
        t.sampleCount;
    textureBytes += bytes;
    return { label: t.label, format: t.format, extent: [t.width, t.height, t.depthOrArrayLayers], bytes };
  });
  return {
    bufferBytes: [...(observer?.liveBuffers ?? [])].reduce((sum, b) => sum + b.size, 0),
    textureBytes,
    buffers: observer?.liveBuffers.size ?? 0,
    textures,
    unknownFormats: [...unknownFormats],
    creations: observer?.creations
  };
}
async function deviceFor(adapter: GPUAdapter) {
  const features: GPUFeatureName[] = [
    "core-features-and-limits",
    "indirect-first-instance",
    "texture-formats-tier1",
    "texture-compression-bc",
    "timestamp-query"
  ];
  for (const f of ["primitive-index", "subgroups", "float32-blendable"] as const)
    if (adapter.features.has(f)) features.push(f);
  const device = await adapter.requestDevice({
    requiredFeatures: features,
    requiredLimits: {
      maxStorageBuffersPerShaderStage: 16,
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
      maxStorageTexturesPerShaderStage: adapter.limits.maxStorageTexturesPerShaderStage,
      maxSampledTexturesPerShaderStage: Math.min(19, adapter.limits.maxSampledTexturesPerShaderStage)
    }
  });
  observer = new ProductionGpuObserver(device);
  // Capture each device's loss policy independently; recovery must not turn the old intentional loss into a failure.
  let expectedLoss = false;
  gpuErrors = attachGpuErrorCollection(device, controller, () => expectedLoss || intentionalLoss);
  return {
    device,
    expectLoss: () => {
      expectedLoss = true;
    }
  };
}
function makeTarget() {
  return renderer!.device.createTexture({
    label: "M5/native 1080p output",
    size: [width, height],
    format: "rgba8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING
  });
}
const camera = new PerspectiveCamera({ aspect: width / height, near: 0.5, far: 80000 });
camera.fovDegrees = 58;
function resetCamera() {
  camera.position.set(...GALLERY_CAMERA.position);
  camera.lookAt({ x: GALLERY_CAMERA.target[0], y: GALLERY_CAMERA.target[1], z: GALLERY_CAMERA.target[2] });
  camera.update();
}
async function draw(count: number, views?: View | View[], update?: (frame: number) => void) {
  const r = renderer!,
    start = r.frame_count,
    deadline = performance.now() + 240000;
  const cpu: number[] = [],
    submitted: number[] = [];
  let updated = -1;
  while (r.frame_count < start + count) {
    check(performance.now() < deadline, `Frame admission timeout: ${Reflect.get(r, "_lastFrameDeferral")}`);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (updated !== r.frame_count) {
      update?.(r.frame_count - start);
      updated = r.frame_count;
    }
    const before = r.frame_count,
      at = performance.now();
    r.render(views ?? view!);
    if (r.frame_count !== before) {
      cpu.push(performance.now() - at);
      submitted.push(performance.now());
    }
  }
  await r.device.queue.onSubmittedWorkDone();
  check(controller.snapshot.errors.length === 0, "GPU errors during production rendering");
  return { start, end: r.frame_count, cpu, submitted };
}
async function image(name: string) {
  const r = renderer!,
    read = r.device.createBuffer({
      size: width * height * 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
  try {
    const enc = r.device.createCommandEncoder({ label: "M5/validation image readback outside measurement" });
    enc.copyTextureToBuffer({ texture: target! }, { buffer: read, bytesPerRow: width * 4 }, [width, height]);
    r.device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const pixels = new Uint8ClampedArray(read.getMappedRange().slice(0));
    read.unmap();
    const sums = [0, 0, 0];
    let nonblack = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      for (let c = 0; c < 3; c++) sums[c]! += pixels[i + c]!;
      if (pixels[i]! + pixels[i + 1]! + pixels[i + 2]! > 0) nonblack++;
    }
    check(nonblack > width * height * 0.9, `${name}: missing output`);
    preview.putImageData(new ImageData(pixels, width, height), 0, 0);
    images.push({ name, png: canvas.toDataURL("image/png").split(",")[1]! });
    samples.push({ image: name, mean: sums.map((s) => s / (width * height)), nonblack });
  } finally {
    read.destroy();
  }
}
async function measure(
  name: string,
  update?: (frame: number) => void,
  instrumentation: "work" | "span" | "off" = "work"
) {
  progress(`${name}: warmup / native ${width}×${height}`);
  const r = renderer!;
  if (instrumentation === "off") r.devtools.setMode("off");
  else {
    const id = prepareRendererProfile(r.devtools, {
      mode: "live",
      timestampEveryAttempts: 1,
      commandSpan: true,
      producerGroups: instrumentation === "work" ? ["work", "weather"] : []
    });
    if (instrumentation === "span") {
      const spanId = "m5-command-span-only";
      if (!r.devtools.profile(spanId))
        r.devtools.registerProfile({ ...r.devtools.profile(id)!, id: spanId, timestampScopes: [227] }, []);
      r.devtools.selectProfile(spanId);
    } else r.devtools.selectProfile(id);
    r.devtools.setMode("live");
  }
  await draw(12, undefined, update);
  const before = r.frameSubmissionEvidence();
  const captured = await draw(60, undefined, update);
  const deadline = performance.now() + 15000;
  let frames = readDevToolsFrames(r.devtools, 256).filter(
    (f) =>
      f.context.rendererFrameIndex >= captured.start &&
      f.context.rendererFrameIndex < captured.end &&
      f.outcome === "submitted"
  );
  while (
    frames.some(
      (f) => f.timings.some((t) => t.status === "pending") || f.metrics.some((m) => m.status === "pending")
    )
  ) {
    check(performance.now() < deadline, `${name}: diagnostic drain timeout`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    frames = readDevToolsFrames(r.devtools, 256).filter(
      (f) =>
        f.context.rendererFrameIndex >= captured.start &&
        f.context.rendererFrameIndex < captured.end &&
        f.outcome === "submitted"
    );
  }
  check(
    instrumentation === "off" || frames.length === 60,
    `${name}: expected 60 submitted GPU frames, got ${frames.length}`
  );
  const commands: number[] = [],
    scopes = new Map<string, number[]>();
  const perFrame = frames.map((f) => {
    const intervals = gpuFrameIntervals(r.devtools.catalog, f);
    check(
      (instrumentation === "span" || intervals.complete) && intervals.commandMs !== null,
      `${name}: incomplete same-clock GPU coverage`
    );
    commands.push(intervals.commandMs);
    const sums = new Map<string, number>();
    for (const t of f.timings) {
      const scope = r.devtools.catalog.scope(t.scopeId);
      if (
        scope.domain === "gpu" &&
        scope.role === "production" &&
        t.parentTimingIndex === null &&
        t.status === "available" &&
        t.durationMs !== null
      )
        sums.set(scope.name, (sums.get(scope.name) ?? 0) + t.durationMs);
    }
    for (const [key, ms] of sums) {
      const values = scopes.get(key) ?? [];
      values.push(ms);
      scopes.set(key, values);
    }
    return {
      frame: f.context.rendererFrameIndex,
      commandMs: intervals.commandMs,
      unattributedMs: intervals.unattributedMs,
      scopes: Object.fromEntries(sums),
      metrics: f.metrics.filter((m) => m.status === "available")
    };
  });
  samples.push({
    name,
    instrumentation,
    resolution: r.resolutionEvidence(),
    gpuCommand: commands.length ? distribution(commands) : null,
    cpuEncode: distribution(captured.cpu),
    submissionInterval: distribution(captured.submitted.slice(1).map((v, i) => v - captured.submitted[i]!)),
    scopes: Object.fromEntries([...scopes].map(([key, values]) => [key, distribution(values)])),
    perFrame,
    admissionBefore: before,
    admissionAfter: r.frameSubmissionEvidence(),
    allocations: allocations()
  });
  await image(name);
}
async function run() {
  try {
    controller.transition("negotiating");
    const started = performance.now();
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    check(adapter, "No WebGPU adapter");
    controller.addEvidence("adapter", snapshotAdapterInfo(adapter.info));
    let owned = await deviceFor(adapter);
    renderer = new Renderer({
      enableVsm: true,
      autoExposure: false,
      fixedExposure: 16,
      renderScale: 1,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: true },
      surfelGi: { enabled: false },
      requiredFeatures: ["timestamp-query"],
      requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
    });
    await renderer.initialize({ context, adapter, device: owned.device });
    renderer.resize(width, height);
    renderer.packed_visibility_sse_threshold = 0.5;
    renderer.bloom_enabled = true;
    world = createWeatherScene();
    world.attachGallery();
    world.media.setLook("morning");
    const env = world.scene.physical_environment;
    const sun = (elevation: number) => {
      const a = (220 * Math.PI) / 180,
        e = (elevation * Math.PI) / 180;
      env.setSun(
        [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)],
        [1.474 * 0.7, 1.8504 * 0.7, 1.91198 * 0.7]
      );
    };
    sun(20);
    resetCamera();
    target = makeTarget();
    view = renderer.createView({
      scene: world.scene,
      camera,
      target,
      renderScale: 1,
      fixedExposure: 16,
      temporal: true
    });
    progress("Preparing complete 24 km terrain and material gallery");
    await renderer.prepare(world.scene);
    controller.transition("ready");
    controller.transition("warming");
    await draw(12);
    controller.addEvidence("startup", {
      to12FramesMs: performance.now() - started,
      pipelines: renderer.pipelinePreparationEvidence(),
      scene: world.metadata
    });
    controller.transition("sampling");
    await measure("combined-static");
    await measure("combined-static-span", undefined, "span");
    await measure("combined-static-off", undefined, "off");
    await measure("combined-motion", (i) => {
      env.setTimeSeconds(i / 30);
      world!.updateMotion(i / 30, true);
      camera.position.x = GALLERY_CAMERA.position[0] + Math.sin(i / 30) * 10;
      camera.update();
    });
    resetCamera();
    world.updateMotion(0, false);
    env.weather.configure({ enabled: false });
    world.media.settings.heightEnabled = false;
    world.media.settings.localEnabled = false;
    world.media.apply();
    await measure("transparent-clear-sky");
    const transparentNodes = world.scene.instances.nodes.filter(
      (node) =>
        node instanceof Mesh && world!.transparentMaterials.includes(node.material as StandardMaterial)
    );
    world.scene.remove(...transparentNodes);
    await measure("opaque-clear-sky");
    world.scene.add(...transparentNodes);
    env.weather.configure({ enabled: true, coverage: 0.65 });
    await measure("cloud-only");
    env.weather.configure({ enabled: false });
    world.media.setLook("shafts");
    world.media.settings.localLights = true;
    world.media.apply();
    sun(8);
    await measure("fog-local-lights-low-sun");
    env.weather.configure({ enabled: true, coverage: 0.38 });
    sun(20);
    world.media.setLook("morning");
    world.setOpacity(0.95);
    await draw(8);
    await image("high-alpha-cloud-fog");
    world.setOpacity(0.55);
    // The stress keeps the full landscape. Twelve intersecting BLEND boxes force >4 nearest layers and tail consumption.
    const stressMaterial = new StandardMaterial();
    stressMaterial.transparency_mode = TransparencyMode.Transparent;
    stressMaterial.draw_side = DrawSide.Double;
    stressMaterial.diffuse_color.set(0.05, 0.4, 0.7, 0.7);
    const stressGeometry = new BoxGeometry(230, 160, 1);
    const stress = Array.from({ length: 12 }, (_, i) => {
      const mesh = Mesh.from(stressGeometry, stressMaterial);
      mesh.position.set(10, 100, 100 - i * 12);
      mesh.castShadow = false;
      return mesh;
    });
    world.scene.add(...stress);
    await renderer.prepare(world.scene);
    await measure("layer-tail-pressure");
    world.scene.remove(...stress);
    env.weather.configure({ prefixBudgetBytes: 512 });
    await draw(4);
    await image("prefix-overflow-combined");
    env.weather.configure({ prefixBudgetBytes: 16 * 1024 * 1024 });
    camera.position.set(0, 3900, 0);
    camera.lookAt({ x: 500, y: 4100, z: -3000 });
    camera.update();
    view.invalidateHistory();
    await draw(8);
    await image("inside-cloud");
    renderer.bloom_enabled=false;renderer.fsr3_enabled=false;
    await draw(4);await image("inside-cloud-no-post");
    world.media.settings.heightEnabled=false;world.media.settings.localEnabled=false;world.media.apply();
    await draw(4);await image("inside-cloud-no-fog");
    env.weather.configure({enabled:false});await draw(4);await image("inside-clear-sky");
    env.weather.configure({enabled:true});world.media.setLook("morning");renderer.bloom_enabled=true;renderer.fsr3_enabled=true;
    for (const elevation of [2, 45]) {
      sun(elevation);
      await draw(4);
    }
    resetCamera();
    sun(20);
    view.invalidateHistory();
    await draw(4);
    samples.push({
      lifecycle: "prefix overflow, cloud interior, low/high sun and camera teleport",
      passed: true
    });
    // Simultaneous profile changes exercise shared pending SSSR compilation across Views.
    const secondaryScene = new Scene();
    secondaryScene.add(Mesh.from(new BoxGeometry(2, 2, 2), new StandardMaterial()));
    const secondaryCamera = new PerspectiveCamera({ aspect: 1 });
    secondaryCamera.position.set(0, 1, 5);
    secondaryCamera.lookAt({ x: 0, y: 0, z: 0 });
    secondaryCamera.update();
    const secondaryTarget = renderer.device.createTexture({
      size: [256, 256],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    const second = renderer.createView({
      scene: world.scene,
      camera,
      target: secondaryTarget,
      fixedExposure: 4
    });
    const third = renderer.createView({
      scene: secondaryScene,
      camera: secondaryCamera,
      target: secondaryTarget,
      fixedExposure: 1
    });
    await renderer.prepare(secondaryScene);
    for (const enabled of [false, true]) {
      env.weather.configure({ enabled });
      await draw(3, [view, second, third]);
    }
    second.dispose();
    third.dispose();
    await renderer.device.queue.onSubmittedWorkDone();
    secondaryTarget.destroy();
    await renderer.releaseScene(secondaryScene);
    secondaryScene.dispose();
    samples.push({
      lifecycle: "same-scene exposure + different-scene concurrent SSSR profiles",
      passed: true
    });
    view.configure({ viewport: { x: 0, y: 0, width: 1280, height: 720 } });
    await draw(3);
    view.configure({ viewport: undefined });
    view.invalidateHistory();
    await draw(3);
    samples.push({ lifecycle: "resize and history cut", passed: true });
    const states = Reflect.get(renderer, "viewStates") as Map<
      unknown,
      { transparency: { encode: (...args: unknown[]) => unknown }; fog: { evidence: { roles: number } } }
    >;
    const state = [...states.values()].find((s) => s.fog.evidence.roles > 0);
    check(state, "Missing active fog View");
    const original = state.transparency.encode,
      beforeAbort = renderer.frame_count;
    state.transparency.encode = function (...args) {
      original.apply(this, args);
      throw new Error("M5 intentional encode abort");
    };
    let aborted = false;
    try {
      renderer.render(view);
    } catch (error) {
      aborted = String(error).includes("M5 intentional encode abort");
    } finally {
      state.transparency.encode = original;
    }
    check(aborted && renderer.frame_count === beforeAbort, "Abort published a frame or was not exercised");
    await draw(3);
    samples.push({ lifecycle: "encode abort / retry", passed: true });
    controller.addEvidence("beforeRecovery", {
      allocations: allocations(),
      memory: renderer.memoryEvidence(),
      pipeline: renderer.pipelinePreparationEvidence()
    });
    progress("Real device destruction and recovery of complete Weather Valley");
    owned.expectLoss();
    gpuErrors?.remove();
    renderer.device.destroy();
    await renderer.device.lost;
    const replacementAdapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    check(replacementAdapter, "Recovery adapter unavailable");
    controller.addEvidence("recoveryAdapter", snapshotAdapterInfo(replacementAdapter.info));
    owned = await deviceFor(replacementAdapter);
    await renderer.recoverAfterDeviceLoss({ device: owned.device, adapter: replacementAdapter });
    target = makeTarget();
    view.configure({ target });
    await draw(12);
    await image("recovered-combined");
    samples.push({
      lifecycle: "real device loss / new epoch / full scene reconstruction",
      passed: true,
      allocations: allocations()
    });
    controller.addEvidence("samples", samples);
    controller.addEvidence("images", images);
    controller.addEvidence("graph", renderer.mainFrameGraphEvidence());
    controller.addEvidence("limitations", [
      "Single GPU; no cross-GPU qualification",
      "API allocation sizes exclude driver/OS residency",
      "P50/P95 from one run; no before/after speedup claim",
      "Numeric GPU oracles complement images; image statistics alone do not prove AAA quality"
    ]);
    controller.transition("draining");
    await renderer.device.queue.onSubmittedWorkDone();
    await Promise.all(observer!.compilationPending);
    check(
      observer!.compilation.every((c) => c.messages.every((m) => m.type !== "error")),
      "Shader compilation errors"
    );
    controller.pass();
    progress("M5 native combined acceptance passed");
  } catch (error) {
    controller.addEvidence("samples", samples);
    controller.addEvidence("images", images);
    controller.fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
    progress(`FAILED ${String(error)}`);
  }
}
void run();
