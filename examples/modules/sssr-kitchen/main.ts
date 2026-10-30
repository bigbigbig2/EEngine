import {
  cookSceneGeometryProductV1,
  createDefaultWebGeometryCookerModule,
  FirstPersonControls,
  PerspectiveCamera,
  RenderDebugView,
  Renderer,
  ShadeImage,
  ShadeTexture,
  type PhysicalLightingDiagnostic
} from "../../../OEngine/src/index.ts";
import { Sampler2D } from "../../../OEngine/src/texture/Sampler2D.ts";
import { createSssrScene } from "./scene.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing SSSR lab element #${id}`);
  return value as T;
}
const input = (id: string) => element<HTMLInputElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);
const canvas = element<HTMLCanvasElement>("viewport");
const { scene, meshCount, updateTarget } = createSssrScene();
const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 100;
camera.fov_degrees = 48;
camera.transform.position.set(8, 4.2, 11.5);
camera.transform.lookAt({ x: -0.4, y: 1.35, z: -1.1 });
camera.update();
const controls = new FirstPersonControls(camera, canvas);
controls.dampingFactor = 1;
controls.enableSpeedWheel = false;
controls.movementSpeed = 3.5;
const abort = new AbortController();
const events = new AbortController();
let renderer: Renderer | undefined;
let initializing: Promise<void> | undefined;
let publishing: Promise<void> | undefined;
let initialized = false;
let disposed = false;
let ready = false;
let failure: string | null = null;
let raf = 0;
let lastTime = 0;
let settingsFrame = 0;
let pendingCapture = false;
let lastCapture: ReturnType<typeof report> | undefined;
let disposeDevTools: (() => void) | undefined;
let releasePromise: Promise<void> | undefined;
let animationTime = 0;
let previousMetricsTime = performance.now();
let previousMetricsFrame = 0;
let submittedFps = 0;
let reflectionProfile: "off" | "base" | "base-coat" = "off";
const gpuErrors: string[] = [];

function neutralEnvironment(): ShadeTexture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  // Constant linear 0.25: readable fallback without washing out reflections.
  sampler.data.fill(0x3400);
  const image = ShadeImage.fromSampler2D(sampler);
  image.color_space = 2;
  return ShadeTexture.from(image);
}
scene.lights.environment = neutralEnvironment();

function applySettings(): void {
  if (!renderer || disposed || !element<HTMLFieldSetElement>("settings").reportValidity()) return;
  const view = select("view").value;
  const lighting = select("lighting").value as PhysicalLightingDiagnostic;
  const lightingChanged = scene.physical_environment.lightingDiagnostic !== lighting;
  renderer.setScreenSpaceReflectionsSettings({
    enabled: input("enabled").checked,
    quality: select("quality").value as "balanced" | "high",
    varianceThreshold: Number(input("variance").value),
    maxRoughness: Number(input("roughness").value),
    strength: Number(input("strength").value),
    thicknessMeters: Number(input("thickness").value),
    metersPerWorldUnit: 1,
    temporalStability: Number(input("stability").value)
  });
  renderer.screenSpaceReflectionDebugLobe = Number(select("lobe").value) as 0 | 1;
  renderer.render_debug_view = view as RenderDebugView;
  renderer.fsr3_enabled = input("fsr3").checked;
  renderer.temporal_jitter_enabled = input("fsr3").checked;
  renderer.setFixedExposure(Number(input("exposure").value));
  scene.physical_environment.setLightingDiagnostic(lighting, false);
  if (lightingChanged) renderer.invalidateTemporalHistory();
  // Renderer setters own signal resets. Inspecting another SSSR product must
  // not turn a warm reflection history into a new camera cut.
  element("roughness-value").textContent = Number(input("roughness").value).toFixed(2);
  element("strength-value").textContent = Number(input("strength").value).toFixed(2);
  element("stability-value").textContent = Number(input("stability").value).toFixed(2);
  const notes: Record<string, string> = {
    none: "最终着色。开关 SSSR 看地面彩色倒影；三条地面粗糙度从左到右为 0.07 / 0.20 / 0.40。",
    "screen-space-reflection-hit-miss": "Hit / Miss：黑色为没有屏幕内命中，白色为较高命中置信度。",
    "screen-space-reflection-resolve": "Prefilter：空间交叉双边降噪后的反射辐射度。",
    "screen-space-reflection-temporal": "Temporal：反射重投影、历史裁剪与累积后的信号。",
    "screen-space-reflection-history-confidence": "History：显示反射历史重投影的接受程度。",
    "screen-space-reflection-samples": "真实反射样本数：黑=0，红=1，绿≈16，青≈32；不含 FSR3 颜色历史。",
    "screen-space-reflection-variance": "最终归一化方差：sqrt(clamp(v,0,1))；亮区容易触发下一帧独立射线。",
    "screen-space-reflection-normal": "实际 Receiver 的 world-space 法线；来自生产 packed normal，非重建示意图。",
    "screen-space-reflection-roughness": "实际 Receiver 的感知粗糙度 sqrt(alpha)，越白越粗糙。",
    "screen-space-reflection-sampling": "蓝=基础射线，橙=方差增发，粉=边界补发，绿=quad 复制，白=镜面独立射线。",
    "screen-space-reflection-reprojection-reason": "红=全局 reset，橙=motion 无效，粉=hard replacement，黄=surface 辐射拒绝/出屏，蓝=几何拒绝，绿=surface 接受，青=virtual 接受。",
    "screen-space-reflection-raw": "实际 Main 追踪后、降噪前的辐射；仅显示当前有效反射接收面，不经过 FSR3 显示累积。",
    "screen-space-reflection-reprojected": "实际重投影历史候选；黑色有效面可能是历史拒绝，结合 Reason/Samples 观察。",
    "screen-space-reflection-endpoint": "黑=未追踪，紫=无效终点，橙=有效零长度；绿亮度=log2(1+世界长度)/8。终点有效不等于屏幕命中。",
  };
  element("hint").textContent = notes[view] ?? notes.none;
  settingsFrame = renderer.frame_count;
  ready = false;
  element("phase").textContent = "正在准备反射视图";
}

function resetCamera(): void {
  camera.transform.position.set(8, 4.2, 11.5);
  controls.lookAt(-0.4, 1.35, -1.1);
  controls.stop();
  controls.saveState();
  camera.update();
  renderer?.invalidateTemporalHistory();
}

function resize(): void {
  if (!renderer || !initialized || disposed) return;
  const width = document.documentElement.clientWidth;
  const height = document.documentElement.clientHeight;
  if (width < 1 || height < 1) return;
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function report() {
  return {
    ready, disposed, failure,
    scene: "procedural SSSR reflection gallery",
    geometry: { primitives: ["BoxGeometry", "UV sphere"], meshCount },
    frame: renderer?.frame_count ?? 0,
    settingsFrame,
    observationFrames: Math.max(0, (renderer?.frame_count ?? 0) - settingsFrame),
    view: select("view").value,
    camera: { position: camera.transform.position.toArray(), forward: camera.transform.forward.toArray() },
    reflections: renderer?.screenSpaceReflectionsSettings ?? null,
    reflectionLobe: renderer?.screenSpaceReflectionDebugLobe ?? 0,
    reflectionProfile,
    lighting: scene.physical_environment.lightingDiagnostic,
    temporal: initialized && !disposed ? renderer?.temporalHistoryEvidence() ?? null : null,
    fsr3Enabled: input("fsr3").checked,
    movingTarget: input("animate").checked,
    submittedFps,
    submission: initialized && !disposed ? renderer?.frameSubmissionEvidence() ?? null : null,
    viewport: { width: canvas.width, height: canvas.height, devicePixelRatio },
    gpuErrors: [...gpuErrors]
  };
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function release(): Promise<void> {
  return (releasePromise ??= (async () => {
    disposed = true;
    ready = false;
    cancelAnimationFrame(raf);
    renderer?.onFrameAvailable.remove(resumeFrame);
    clearInterval(metricsTimer);
    abort.abort();
    events.abort();
    controls.dispose();
    disposeDevTools?.();
    disposeDevTools = undefined;
    element<HTMLFieldSetElement>("settings").disabled = true;
    if (initializing) await initializing.catch(() => undefined);
    if (publishing) await publishing.catch(() => undefined);
    try {
      if (initialized) await renderer?.releaseScene(scene);
    } finally {
      renderer?.destroy();
      renderer = undefined;
      element("phase").textContent = failure ? "失败 · 已释放" : "已释放";
    }
  })());
}

function fail(error: unknown): void {
  if (disposed) return;
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  element("error").textContent = failure;
  console.error(error);
  void release().catch(console.error);
}

function draw(delta: number): void {
  if (!renderer || disposed) return;
  try {
    const before = renderer.frame_count;
    renderer.render(camera, scene, delta);
    if (renderer.deviceLost) throw new Error("WebGPU device lost");
    const submitted = renderer.frame_count > before;
    if (submitted) {
      const frames = renderer.frame_count - settingsFrame;
      ready = frames >= 32;
      element("phase").textContent = ready
        ? `观察预热完成 · ${meshCount} 个几何体`
        : `观察预热 ${frames}/32 帧 · 不代表所有像素历史已接受`;
    }
    if (pendingCapture && ready && submitted) {
      pendingCapture = false;
      lastCapture = report();
      const frameId = lastCapture.frame;
      const view = lastCapture.view;
      canvas.toBlob((blob) => {
        if (!disposed && blob) download(blob, `sssr-geometry-${view}-${frameId}.png`);
      }, "image/png");
    }
  } catch (error) {
    fail(error);
  }
}

function frame(): void {
  if (disposed) return;
  const time = performance.now();
  const delta = lastTime === 0 ? 1 / 60 : Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
  lastTime = time;
  controls.update(delta);
  if (input("animate").checked) {
    animationTime += delta;
    updateTarget(animationTime);
  }
  draw(delta);
  if (!disposed) raf = requestAnimationFrame(frame);
}

// Retry an admission-deferred render when the GPU fence frees a frame slot.
// Input and simulation advance only on RAF, never a second time on this retry.
function resumeFrame(): void {
  if (!disposed && document.visibilityState === "visible") draw(0);
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas unavailable");
  renderer = new Renderer({
    devtoolsBudget: new URLSearchParams(location.search).get("devtools") === "1"
      ? (await import("../../shared/devtools-host")).DEMO_CAPTURE_BUDGET
      : undefined,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: false,
    enablePhysicalEnvironment: false,
    autoExposure: false,
    fixedExposure: 1,
    renderScale: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: SSSR_KITCHEN_PRESET,
    surfaceCacheGi: { enabled: false }
  });
  initializing = renderer.initialize({ context }).then(() => { initialized = true; });
  await initializing;
  if (disposed) return;
  renderer.device.addEventListener("uncapturederror", (event) => {
    if (gpuErrors.length < 64) gpuErrors.push(event.error.message);
    fail(new Error(event.error.message));
  }, { signal: events.signal });
  renderer.pixel_ratio = 1;
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  resize();
  element("phase").textContent = "正在烘焙程序几何";
  const cooker = await createDefaultWebGeometryCookerModule();
  const product = await cookSceneGeometryProductV1(scene, {
    module: cooker,
    producerId: "sssr-geometry-lab",
    producerVersion: "1",
    maxDecodedProductBytes: 16 * 1024 * 1024
  });
  if (disposed) return;
  publishing = renderer.uploadCookedSceneProduct(scene, product).then(() => undefined);
  await publishing;
  if (disposed) return;
  resetCamera();
  applySettings();
  element<HTMLFieldSetElement>("settings").disabled = false;
  applySettings();
  if (new URLSearchParams(location.search).get("devtools") === "1") {
    const { createDevToolsHost } = await import("../../shared/devtools-host");
    const host = createDevToolsHost({
      renderer: () => renderer,
      report,
      release,
      setCamera(position, target, cut) {
        camera.transform.position.set(...position);
        controls.lookAt(...target);
        controls.stop();
        camera.update();
        if (cut) renderer?.invalidateTemporalHistory();
      },
      closeView: () => controls.stop()
    });
    Object.assign(window, { rendererDevTools: host });
    disposeDevTools = host.disposeUi;
  }
  if (!disposed) {
    renderer.onFrameAvailable.add(resumeFrame);
    previousMetricsFrame = renderer.frame_count;
    previousMetricsTime = performance.now();
    raf = requestAnimationFrame(frame);
  }
}

function guarded(action: () => void): () => void {
  return () => { try { action(); } catch (error) { fail(error); } };
}
function on(id: string, action: () => void, type = "click"): void {
  element(id).addEventListener(type, guarded(action), { signal: events.signal });
}
for (const id of ["view", "enabled", "quality", "variance", "lobe", "thickness", "lighting", "fsr3", "exposure"])
  on(id, applySettings, "change");
for (const id of ["roughness", "strength", "stability"]) {
  on(id, () => {
    element(`${id}-value`).textContent = Number(input(id).value).toFixed(2);
  }, "input");
  on(id, applySettings, "change");
}
on("reset-camera", resetCamera);
on("reset-settings", () => {
  select("view").value = "none";
  select("quality").value = SSSR_KITCHEN_PRESET.quality;
  input("variance").value = String(SSSR_KITCHEN_PRESET.varianceThreshold);
  select("lobe").value = "0";
  select("lighting").value = "all";
  input("enabled").checked = true;
  input("fsr3").checked = true;
  input("animate").checked = false;
  animationTime = 0;
  updateTarget(0);
  input("roughness").value = String(SSSR_KITCHEN_PRESET.maxRoughness);
  input("strength").value = String(SSSR_KITCHEN_PRESET.strength);
  input("thickness").value = String(SSSR_KITCHEN_PRESET.thicknessMeters);
  input("stability").value = String(SSSR_KITCHEN_PRESET.temporalStability);
  input("exposure").value = "1";
  applySettings();
});
on("capture", () => {
  if (ready) { controls.stop(); pendingCapture = true; }
});
on("export", () => {
  const snapshot = lastCapture ?? report();
  download(new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" }),
    `sssr-geometry-${snapshot.view}-${snapshot.frame}.json`);
});
on("dispose", () => { void release().catch(console.error); });
function togglePanel(): void {
  const hidden = element("panel").classList.toggle("hidden");
  element("toggle-panel").textContent = hidden ? "显示面板 · H" : "隐藏面板 · H";
}
on("toggle-panel", togglePanel);
window.addEventListener("keydown", (event) => {
  if ((event.target as HTMLElement)?.matches("input, select, textarea")) return;
  if (event.code === "KeyH" && !event.repeat) togglePanel();
}, { signal: events.signal });
canvas.addEventListener("pointerdown", () => {
  controls.enabled = true;
  canvas.focus();
}, { capture: true, signal: events.signal });
element("panel").addEventListener("pointerdown", () => {
  controls.stop();
  controls.enabled = false;
}, { signal: events.signal });
window.addEventListener("resize", resize, { signal: events.signal });
window.addEventListener("pagehide", () => { void release().catch(console.error); },
  { once: true, signal: events.signal });
const metricsTimer = window.setInterval(() => {
  if (!renderer || !initialized || disposed) return;
  const now = performance.now();
  submittedFps = (renderer.frame_count - previousMetricsFrame) * 1000 / (now - previousMetricsTime);
  previousMetricsFrame = renderer.frame_count;
  previousMetricsTime = now;
  element("fps").textContent = `${submittedFps.toFixed(1)} FPS · ${canvas.width} × ${canvas.height}`;
  reflectionProfile = renderer.graphics.render_world.runtime(scene)?.nativeMaterials?.reflectionProfile ?? "off";
  const temporal = renderer.temporalHistoryEvidence();
  const reconstruction = temporal.reconstruction === "fsr3"
    ? temporal.temporalPolicy === "native" ? "FSR3 Native AA" : "FSR3 Upscaling"
    : "颜色时域关闭";
  const lobes = reflectionProfile === "base-coat" ? 2 : reflectionProfile === "base" ? 1 : 0;
  element("pipeline").textContent = `${reconstruction} · ${lobes} 个反射 lobe · 方差阈值 ${renderer.screenSpaceReflectionsSettings.varianceThreshold}`;
  element("metrics").textContent = JSON.stringify({
    frame: renderer.frame_count,
    geometry: { primitives: ["BoxGeometry", "UV sphere"], meshCount },
    reflections: renderer.screenSpaceReflectionsSettings,
    reflectionDebugLobe: renderer.screenSpaceReflectionDebugLobe,
    reflectionProfile,
    temporal,
    resolution: renderer.resolutionEvidence(),
    submission: renderer.frameSubmissionEvidence(),
    gpuErrors
  }, null, 2);
  element<HTMLButtonElement>("capture").disabled = !ready;
}, 1000);
Object.assign(window, { __sssrKitchen: { report, dispose: release } });
void start().catch(fail);
