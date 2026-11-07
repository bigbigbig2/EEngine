import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { PANEL } from "./panel.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  VSM_DEFAULT_SETTINGS,
  type RenderDebugViewName,
  type VsmSettings
} from "../../../engine/src/index.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import {
  createSkyScene,
  SKY_SCENE_DEFAULTS,
  type LightingDiagnostic,
  type SkySceneSettings
} from "./scene.ts";

const ui = new ExampleControls(PANEL);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

declare global {
  interface Window {
    skyModuleDemo: {
      report: () => Record<string, unknown>;
    };
  }
}

const element = <T extends HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing sky module element #${id}`);
  return value as T;
};

const canvas = element<HTMLCanvasElement>("viewport");
const phase = element("phase");
const elapsed = element("elapsed");

ui.output("diagnostics");
ui.output("dirty");

const sceneState: Mutable<SkySceneSettings> = { ...SKY_SCENE_DEFAULTS };
const vsmState: Mutable<VsmSettings> = { ...VSM_DEFAULT_SETTINGS };
const quality = {
  antiAliasing: true,
  cameraJitter: true
};
let renderScale = 0.7;
const query = new URLSearchParams(location.search);
const autoExposure = query.get("exposure") === "auto";
const fixedExposure = Number(query.get("fixedExposure") ?? 3.2);
const camera = new PerspectiveCamera();
camera.fovDegrees = 55;
camera.near = 0.25;
camera.far = 1_000;
camera.position.set(72, 38, 92);
camera.lookAt({ x: 0, y: 12, z: 0 });
const orbit = new OrbitControls(camera, canvas);
orbit.target.set(0, 12, 0);
orbit.minDistance = 8;
orbit.maxDistance = 600;
orbit.maxPolarAngle = Math.PI * 0.49;
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.stopListenToKeyEvents();

let renderer: Renderer | undefined;
let skyScene: ReturnType<typeof createSkyScene> | undefined;
let disposed = false;
let running = false;
let lastTime = performance.now();
let frameCount = 0;
let cpuMs = 0;
const startTime = performance.now();

function setPhase(text: string): void {
  phase.textContent = text;
  elapsed.textContent = `${((performance.now() - startTime) / 1000).toFixed(1)} s`;
}

function fail(reason: unknown): void {
  const message = reason instanceof Error ? reason.message : String(reason);
  running = false;
  ui.text("error", message);
  setPhase(message);
  console.error(reason);
}

function updateRange(id: string, value: number, digits = 2): void {
  ui.text(`${id}-value`, value.toFixed(digits));
}

function bindRange(
  id: string,
  target: Mutable<SkySceneSettings>,
  key: keyof SkySceneSettings,
  digits = 2
): void {
  ui.onChange(id, () => {
    target[key] = ui.number(id) as never;
    updateRange(id, ui.number(id), digits);
    applySettings();
  });
  updateRange(id, ui.number(id), digits);
}

function bindVsmRange(id: string, key: keyof VsmSettings, digits = 2): void {
  ui.onChange(id, () => {
    vsmState[key] = ui.number(id) as never;
    updateRange(id, ui.number(id), digits);
    if (renderer) {
      renderer.setVsmSettings({ [key]: ui.number(id) });
    }
    ui.text("dirty", "已应用");
  });
  updateRange(id, ui.number(id), digits);
}

function syncRendererSettings(): void {
  if (!renderer) return;
  renderer.shadowVisibilityEnabled = ui.flag("vsm");
  renderer.setVsmSettings(vsmState);
  renderer.setResolutionScale(renderScale);
  renderer.fsr3_enabled = quality.antiAliasing;
  renderer.temporal_jitter_enabled = quality.cameraJitter;
  renderer.render_debug_view = ui.value("debug-view") as RenderDebugViewName;
}

function applySettings(): void {
  skyScene?.apply(sceneState);
  syncRendererSettings();
  ui.text("dirty", "已应用");
}

function resize(): void {
  if (!renderer) return;
  const width = Math.max(320, window.innerWidth);
  const height = Math.max(240, window.innerHeight);
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function setQuality(key: keyof typeof quality, checked: boolean): void {
  quality[key] = checked;
  if (key === "antiAliasing" && !checked) {
    // Renderer temporal bypass requires native output resolution.
    renderScale = 1;
    ui.set("render-scale", "1");
    ui.text("render-scale-value", "100%");
  }
  renderer?.invalidateTemporalHistory();
  syncRendererSettings();
  ui.text("dirty", "已应用");
}

function report(): Record<string, unknown> {
  return {
    example: "sky-atmosphere",
    design: "Mesa Commons / new module scene",
    source: import.meta.url,
    scene: sceneState,
    metadata: skyScene?.metadata ?? null,
    camera: {
      position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
      target: { x: orbit.target.x, y: orbit.target.y, z: orbit.target.z }
    },
    vsm: {
      enabled: ui.flag("vsm"),
      settings: renderer?.vsmSettings ?? vsmState,
      diagnostics: renderer?.vsmDiagnostics?.() ?? null
    },
    quality: {
      ...quality,
      renderScale,
      jitterActive: renderer?.temporalJitterActive ?? false
    },
    resolution: renderer?.resolutionEvidence() ?? null,
    submission: renderer?.frameSubmissionEvidence() ?? null,
    frame: renderer?.frame_count ?? frameCount,
    devtools: renderer
      ? { deviceLost: renderer.deviceLost, rejectedCallbacks: renderer.devtools.rejectedCallbacks }
      : null
  };
}

function refreshDiagnostics(): void {
  ui.text("diagnostics", JSON.stringify(report(), null, 2));
}

function frame(time: number): void {
  if (disposed) return;
  requestAnimationFrame(frame);
  if (!running || !renderer || !skyScene) return;
  const delta = Math.min((time - lastTime) / 1000, 0.1);
  lastTime = time;
  orbit.update(delta);
  const started = performance.now();
  renderer.render(skyScene.scene, camera, delta);
  cpuMs = performance.now() - started;
  frameCount += 1;
}

function wireControls(): void {
  bindRange("sun-azimuth", sceneState, "sunAzimuth", 1);
  bindRange("sun-elevation", sceneState, "sunElevation", 1);
  bindRange("sun", sceneState, "sunScale");
  bindRange("sky", sceneState, "skyScale");
  bindVsmRange("vsm-radius", "filterRadiusTexels");
  bindVsmRange("vsm-depth-bias", "depthBiasTexels");
  bindVsmRange("vsm-angular-bias", "angularBiasTexels");
  bindVsmRange("vsm-coverage", "clipExtentScale");
  ui.onChange("aerial-perspective", () => {
    sceneState.aerial = ui.flag("aerial-perspective");
    applySettings();
  });
  ui.onChange("lighting-contribution", () => {
    sceneState.lightingView = ui.value("lighting-contribution") as LightingDiagnostic;
    applySettings();
  });
  ui.onChange("debug-view", syncRendererSettings);
  ui.onChange("vsm", () => {
    syncRendererSettings();
  });
  ui.onChange("fsr3", () => setQuality("antiAliasing", ui.flag("fsr3")));
  ui.onChange("jitter", () => setQuality("cameraJitter", ui.flag("jitter")));
  ui.watch("vsm-radius", () => ui.disable("vsm-radius", renderer?.vsmSettings.filterMode !== "soft-pcss"));
  ui.onChange("vsm-filter", () => {
    vsmState.filterMode = ui.value("vsm-filter") as VsmSettings["filterMode"];
    syncRendererSettings();
  });
  ui.onChange("vsm-debug-view", () => {
    vsmState.debugView = ui.value("vsm-debug-view") as VsmSettings["debugView"];
    syncRendererSettings();
  });
  ui.onAction("vsm-rebuild", () => {
    renderer?.invalidateVsmPages();
    ui.text("dirty", "已应用");
  });
  ui.onAction("vsm-reset", () => {
    Object.assign(vsmState, VSM_DEFAULT_SETTINGS);
    syncVsmInputs();
    syncRendererSettings();
  });
  ui.onChange("render-scale", () => {
    renderScale = ui.number("render-scale");
    ui.text("render-scale-value", `${Math.round(renderScale * 100)}%`);
    syncRendererSettings();
  });
  ui.onAction("frame-scene", () => {
    camera.position.set(72, 38, 92);
    camera.lookAt({ x: 0, y: 12, z: 0 });
    orbit.target.set(0, 12, 0);
    renderer?.invalidateTemporalHistory();
  });
  ui.onAction("fullscreen", () => {
    void document.documentElement.requestFullscreen?.();
  });
  ui.onAction("export", () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `sky-atmosphere-${renderer?.frame_count ?? 0}.png`;
      link.click();
      URL.revokeObjectURL(url);
    }, "image/png");
  });
  ui.set("exposure-mode", autoExposure ? "auto" : "fixed");
  ui.set("fixed-exposure", String(fixedExposure));
  ui.onChange("exposure-mode", () => {
    const next = new URL(location.href);
    next.searchParams.set("exposure", ui.value("exposure-mode"));
    next.searchParams.set("fixedExposure", ui.value("fixed-exposure"));
    location.assign(next.href);
  });
  ui.onChange("fixed-exposure", () => {
    if (autoExposure) return;
    const next = new URL(location.href);
    next.searchParams.set("fixedExposure", ui.value("fixed-exposure"));
    location.assign(next.href);
  });
  window.addEventListener("resize", resize);
}

function syncVsmInputs(): void {
  for (const [id, value, digits] of [
    ["vsm-radius", vsmState.filterRadiusTexels, 2],
    ["vsm-depth-bias", vsmState.depthBiasTexels, 2],
    ["vsm-angular-bias", vsmState.angularBiasTexels, 2],
    ["vsm-coverage", vsmState.clipExtentScale, 2]
  ] as const) {
    ui.set(id, String(value));
    updateRange(id, value, digits);
  }
  ui.set("vsm-filter", vsmState.filterMode);
  ui.set("vsm-debug-view", vsmState.debugView);
}

async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("当前浏览器没有 WebGPU，请使用支持 WebGPU 的浏览器。");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU canvas context");
  skyScene = createSkyScene();
  wireControls();
  setPhase("初始化 WebGPU…");
  renderer = new Renderer({
    autoExposure,
    fixedExposure,
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: {
      enabled: false
    },
    renderScale,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  renderer.bloom_enabled = false;
  await renderer.initialize({ context });
  const disposeTools = await mountDemoDevTools(renderer);
  ui.panel.onDispose(disposeTools);
  resize();
  applySettings();
  setPhase("准备程序化场景…");
  await renderer.prepare(skyScene.scene);
  running = true;
  setPhase(`就绪 · ${skyScene.metadata.instances} 个实例 / ${skyScene.metadata.triangles} 三角形`);
  refreshDiagnostics();
  window.skyModuleDemo = { report };
  requestAnimationFrame(frame);
}

window.addEventListener(
  "pagehide",
  () => {
    disposed = true;
    running = false;
    orbit.dispose();
    renderer?.destroy();
  },
  { once: true }
);

void start()
  .then(() => observeRendererControls(ui, () => renderer))
  .catch(fail);

window.addEventListener("pagehide", () => ui.dispose(), { once: true });

ui.panel.onRefresh(refreshDiagnostics, { folder: ui.section("Diagnostics"), intervalMs: 1000 });

ui.panel.onRefresh(
  () => {
    elapsed.textContent = `${((performance.now() - startTime) / 1000).toFixed(1)} s`;
  },
  { intervalMs: 1000 }
);

ui.metric("quick-cpu", "Render call", () => `${cpuMs.toFixed(2)} ms`);
ui.metric("quick-gpu", "GPU command", () => "--");
