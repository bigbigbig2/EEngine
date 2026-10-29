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

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing SSSR lab element #${id}`);
  return value as T;
}
const input = (id: string) => element<HTMLInputElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);
const canvas = element<HTMLCanvasElement>("viewport");
const { scene, meshCount } = createSssrScene();
const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 100;
camera.fov_degrees = 48;
camera.transform.position.set(7.6, 5.2, 10.8);
camera.transform.lookAt({ x: 0, y: 1.1, z: -0.8 });
camera.update();
const controls = new FirstPersonControls(camera, canvas);
controls.dampingFactor = 1;
controls.enableSpeedWheel = false;
controls.movementSpeed = 3.5;
const abort = new AbortController();
const events = new AbortController();
let renderer: Renderer | undefined;
let initializing: Promise<void> | undefined;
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
const gpuErrors: string[] = [];

function neutralEnvironment(): ShadeTexture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(0x3c00);
  const image = ShadeImage.fromSampler2D(sampler);
  image.color_space = 2;
  return ShadeTexture.from(image);
}
scene.lights.environment = neutralEnvironment();

function applySettings(): void {
  if (!renderer || disposed || !element<HTMLFieldSetElement>("settings").reportValidity()) return;
  const view = select("view").value;
  renderer.setScreenSpaceReflectionsSettings({
    enabled: input("enabled").checked,
    quality: select("quality").value as "balanced" | "high",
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
  scene.physical_environment.setLightingDiagnostic(select("lighting").value as PhysicalLightingDiagnostic, false);
  renderer.invalidateTemporalHistory();
  element("roughness-value").textContent = Number(input("roughness").value).toFixed(2);
  element("strength-value").textContent = Number(input("strength").value).toFixed(2);
  element("stability-value").textContent = Number(input("stability").value).toFixed(2);
  const notes: Record<string, string> = {
    none: "最终着色。地面、镜面板和三种粗糙度物体同时提供反射接收面与屏幕内反射内容。",
    "screen-space-reflection-hit-miss": "Hit / Miss：黑色为没有屏幕内命中，白色为较高命中置信度。",
    "screen-space-reflection-resolve": "Prefilter：空间交叉双边降噪后的反射辐射度。",
    "screen-space-reflection-temporal": "Temporal：反射重投影、历史裁剪与累积后的信号。",
    "screen-space-reflection-history-confidence": "History：显示反射历史重投影的接受程度。"
  };
  element("hint").textContent = notes[view] ?? notes.none;
  settingsFrame = renderer.frame_count;
  ready = false;
  element("phase").textContent = "正在准备反射视图";
}

function resetCamera(): void {
  camera.transform.position.set(7.6, 5.2, 10.8);
  controls.lookAt(0, 1.1, -0.8);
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
    scene: "procedural SSSR reflection room",
    geometry: { primitive: "BoxGeometry", meshCount },
    frame: renderer?.frame_count ?? 0,
    settingsFrame,
    view: select("view").value,
    camera: { position: camera.transform.position.toArray(), forward: camera.transform.forward.toArray() },
    reflections: renderer?.screenSpaceReflectionsSettings ?? null,
    reflectionLobe: renderer?.screenSpaceReflectionDebugLobe ?? 0,
    lighting: scene.physical_environment.lightingDiagnostic,
    temporal: initialized && !disposed ? renderer?.temporalHistoryEvidence() ?? null : null,
    fsr3Enabled: input("fsr3").checked,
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
    clearInterval(metricsTimer);
    abort.abort();
    events.abort();
    controls.dispose();
    disposeDevTools?.();
    disposeDevTools = undefined;
    element<HTMLFieldSetElement>("settings").disabled = true;
    if (initializing) await initializing.catch(() => undefined);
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

function frame(time: number): void {
  if (!renderer || disposed) return;
  try {
    const delta = lastTime === 0 ? 1 / 60 : Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
    lastTime = time;
    controls.update(delta);
    const before = renderer.frame_count;
    renderer.render(camera, scene, delta);
    if (renderer.deviceLost) throw new Error("WebGPU device lost");
    const submitted = renderer.frame_count > before;
    if (submitted && renderer.frame_count > settingsFrame + 2) {
      ready = true;
      element("phase").textContent = "就绪 · 11 个简单几何体";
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
    raf = requestAnimationFrame(frame);
  } catch (error) {
    fail(error);
  }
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
    screenSpaceReflections: {
      enabled: true,
      quality: "balanced",
      maxRoughness: 0.6,
      thicknessMeters: 0.02,
      metersPerWorldUnit: 1,
      temporalStability: 0.7
    },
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
  await renderer.uploadCookedSceneProduct(scene, product);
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
  if (!disposed) raf = requestAnimationFrame(frame);
}

function guarded(action: () => void): () => void {
  return () => { try { action(); } catch (error) { fail(error); } };
}
function on(id: string, action: () => void, type = "click"): void {
  element(id).addEventListener(type, guarded(action), { signal: events.signal });
}
for (const id of ["view", "enabled", "quality", "lobe", "thickness", "lighting", "fsr3", "exposure"])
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
  select("quality").value = "balanced";
  select("lobe").value = "0";
  select("lighting").value = "all";
  input("enabled").checked = true;
  input("fsr3").checked = false;
  input("roughness").value = "0.6";
  input("strength").value = "1";
  input("thickness").value = "0.02";
  input("stability").value = "0.7";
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
  element("metrics").textContent = JSON.stringify({
    frame: renderer.frame_count,
    geometry: { primitive: "BoxGeometry", meshCount },
    reflections: renderer.screenSpaceReflectionsSettings,
    reflectionDebugLobe: renderer.screenSpaceReflectionDebugLobe,
    resolution: renderer.resolutionEvidence(),
    gpuErrors
  }, null, 2);
  element<HTMLButtonElement>("capture").disabled = !ready;
}, 1000);
Object.assign(window, { __sssrKitchen: { report, dispose: release } });
void start().catch(fail);
