import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { PANEL } from "./panel.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { readDevToolsFrames, prepareRendererProfile } from "../../../engine/src/devtools/index.ts";
import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  RenderDebugView
} from "../../../engine/src/index.ts";
import { createDevToolsHost, mountDemoDevTools } from "../../shared/devtools-host.ts";
import { getRenderDebugViewStatus } from "../../../engine/src/debug/RenderDebugView.ts";
import { exampleImageKernels } from "../../shared/image-kernels";
import { loadCookedScene } from "../../lib/cooked-scene";
import { dungeonResourceBudget } from "../dungeon-warkarma-texture-compression/resource-budget";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "cooked",
  scene: () => scene
});
const ui = new ExampleControls(PANEL);

const element = <T extends HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing AO lab element #${id}`);
  return value as T;
};
const canvas = element<HTMLCanvasElement>("viewport");

const scene = new Scene();
const camera = new PerspectiveCamera();
camera.fovDegrees = 45;
camera.near = 0.05;
camera.far = 500;
const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.minDistance = 0.2;
orbit.maxDistance = 150;
const abort = new AbortController();
let renderer: Renderer | undefined;
let initialized = false;
let initializing: Promise<void> | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let loading: Promise<Awaited<ReturnType<typeof loadCookedScene>>> | undefined;
let ready = false;
let disposed = false;
let failure: string | null = null;
let raf = 0;
let lastTime = performance.now();
let releasePromise: Promise<void> | undefined;
let settingsFrame = 0;

function resetCamera(): void {
  if (!cooked) return;
  const { center: c, radius: r } = cooked.framing;
  const halfFov = Math.atan(Math.tan((camera.fovDegrees * Math.PI) / 360) * Math.min(1, camera.aspect));
  const distance = (r / Math.sin(halfFov)) * 1.12;
  camera.near = Math.max(0.01, r / 5000);
  camera.far = r * 20;
  orbit.minDistance = r / 1000;
  orbit.maxDistance = r * 15;
  camera.position.set(c[0] + distance * 0.6, c[1] + distance * 0.5, c[2] + distance * Math.sqrt(0.39));
  orbit.target.set(c[0], c[1], c[2]);
  camera.lookAt(orbit.target);
  orbit.reset();
  camera.update();
  renderer?.invalidateTemporalHistory();
}

function resize(): void {
  if (!renderer || disposed) return;
  const width = document.documentElement.clientWidth;
  const height = document.documentElement.clientHeight;
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
  orbit.updateViewportSize();
}

function applySettings(): void {
  if (!renderer || disposed) return;
  const enabled = ui.flag("enabled");
  if (!enabled && ui.value("view").startsWith("ao-")) {
    ui.set("view", RenderDebugView.AmbientOcclusion);
  }
  for (const option of ui.options("view")) {
    option.disabled = !enabled && option.value.startsWith("ao-");
  }
  renderer.setAmbientOcclusionSettings({
    enabled,
    radiusMeters: Number(ui.value("radius")),
    metersPerWorldUnit: Number(ui.value("scale")),
    strength: Number(ui.value("strength")),
    finalValuePower: Number(ui.value("power")),
    mode: ui.value("ao-mode") as "performance" | "fast" | "directional" | "reference"
  });
  renderer.fsr3_enabled = ui.flag("temporal");
  renderer.temporal_jitter_enabled = ui.flag("temporal");
  renderer.render_debug_view = ui.value("view") as RenderDebugView;
  ui.text(
    "hint",
    renderer.render_debug_view === RenderDebugView.None
      ? "切换最终 AO 与完整画面，观察墙角、门框和地面接触处。"
      : getRenderDebugViewStatus(renderer.render_debug_view).reason
  );
  scene.physical_environment.setLightingDiagnostic(ui.value("lighting") as "all" | "diffuse-only", false);
  settingsFrame = renderer.frame_count;
}

function report() {
  return {
    ready,
    disposed,
    failure,
    source: "dungeon_warkarma.glb / offline cooked",
    sceneSource: cooked?.manifest.source ?? null,
    cook: cooked?.manifest.evidence ?? null,
    frame: renderer?.frame_count ?? 0,
    settingsFrame,
    view: ui.value("view"),
    viewport: { width: canvas.width, height: canvas.height, dpr: devicePixelRatio },
    resolution: initialized && !disposed ? (renderer?.resolutionEvidence() ?? null) : null,
    adapter: initialized ? (renderer?.adapter_info ?? null) : null,
    capabilities: initialized ? (renderer?.capabilities ?? null) : null,
    fixedExposure: Number(ui.value("exposure")),
    temporal: initialized && !disposed ? (renderer?.temporalHistoryEvidence() ?? null) : null,
    camera: { position: camera.position.toArray(), target: orbit.target.toArray() },
    ao: renderer?.ambientOcclusionSettings ?? null,
    refinement: initialized && !disposed ? (renderer?.sceneRefinementEvidence(scene) ?? null) : null,
    diagnostics: renderer
      ? { deviceLost: renderer.deviceLost, rejectedCallbacks: renderer.devtools.rejectedCallbacks }
      : null,
    memory: initialized && !disposed ? (renderer?.memoryEvidence() ?? null) : null,
    frames: renderer
      ? readDevToolsFrames(renderer.devtools).filter(
          (frame) => frame.context.rendererFrameIndex > settingsFrame + 30
        )
      : []
  };
}

function status() {
  return {
    ready,
    disposed,
    failure,
    frame: renderer?.frame_count ?? 0,
    phase: element("phase").textContent,
    refinement: initialized && !disposed ? renderer?.sceneRefinementEvidence(scene)?.phase : null
  };
}

async function release(): Promise<void> {
  loader.cancel();
  return (releasePromise ??= (async () => {
    disposed = true;
    ui.dispose();
    ready = false;
    cancelAnimationFrame(raf);
    abort.abort();
    orbit.dispose();
    if (initializing) await initializing.catch(() => undefined);
    // A cancelled loader owns partial products until its rejection/cleanup settles.
    if (loading) await loading.catch(() => undefined);
    try {
      if (renderer && initialized) await renderer.releaseScene(scene);
    } finally {
      cooked?.dispose();
      renderer?.destroy();
      renderer = undefined;
      element("phase").textContent = "已释放";
    }
  })());
}

function fail(error: unknown): void {
  loader.fail(error);
  if (disposed) return;
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  ui.text("error", failure);
  element("phase").textContent = "失败";
  console.error(error);
  void release().catch((releaseError) => {
    ui.text("error", ui.text("error") + `\nRelease: ${String(releaseError)}`);
    console.error(releaseError);
  });
}

function frame(time: number): void {
  if (!renderer || disposed) return;
  try {
    const delta = Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
    lastTime = time;
    orbit.update(delta);
    if (allowPanelFrame(renderer)) renderer.render(scene, camera, delta);
    if (renderer.deviceLost) throw new Error("WebGPU device lost");
    if (!ready && renderer.sceneRefinementEvidence(scene)?.phase === "view-settled") {
      ready = true;
      element("phase").textContent = "就绪 · 完整 Dungeon 场景";
    }
    raf = requestAnimationFrame(frame);
  } catch (error) {
    fail(error);
  }
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas unavailable");
  const imageTextureKernels = await loader.task("environment", "读取并校验本地图像处理内核", () =>
    exampleImageKernels()
  );
  if (disposed) return;
  renderer = new Renderer({
    imageTextureKernels,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: false,
    enablePhysicalEnvironment: true,
    autoExposure: false,
    fixedExposure: 5,
    renderScale: 1,
    ambientOcclusion: { enabled: true, mode: "fast" },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false }
  });
  initializing = loader.initialize(renderer, { context }).then(() => {
    initialized = true;
  });
  await initializing;
  if (disposed) return;
  renderer.fsr3_enabled = false;
  // The AO lab compares full-resolution pixels at 1:1 CSS scale, independent of OS DPR.
  renderer.pixel_ratio = 1;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  const disposeTools = await mountDemoDevTools(renderer);
  ui.panel.onDispose(disposeTools);
  resize();
  applySettings();
  loading = loadCookedScene(
    renderer,
    scene,
    new URL("/integrated/dungeon-warkarma-texture-compression/assets/cooked/", location.href).href,
    abort.signal,
    (message) => {
      element("phase").textContent = message;
    },
    dungeonResourceBudget(null).geometryCapacityBytes
  );
  cooked = await loading;
  if (disposed) return;
  resetCamera();
  lastTime = performance.now();
  raf = requestAnimationFrame(frame);
}

for (const id of [
  "view",
  "enabled",
  "ao-mode",
  "radius",
  "scale",
  "strength",
  "power",
  "lighting",
  "temporal"
]) {
  ui.onChange(id, () => {
    try {
      applySettings();
    } catch (error) {
      fail(error);
    }
  });
}
ui.onChange("profile", () => {
  const enabled = ui.flag("profile");
  if (renderer) {
    renderer.devtools.selectProfile(
      prepareRendererProfile(renderer.devtools, { mode: "live", timestampEveryAttempts: 1 })
    );
    renderer.devtools.setMode(enabled ? "live" : "off");
  }
  settingsFrame = renderer?.frame_count ?? 0;
});
ui.onAction("reset", resetCamera);
ui.onChange("exposure", () => {
  try {
    renderer?.setFixedExposure(Number(ui.value("exposure")));
  } catch (error) {
    fail(error);
  }
});
ui.onAction("dispose", () => {
  void release().catch((error) => {
    failure = `Release: ${String(error)}`;
    ui.text("error", failure);
    console.error(error);
  });
});
ui.watch("capture", () => ui.disable("capture", !ready));
ui.onAction("capture", () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" })
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "xegtao-diagnostic.json";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
const stopRefresh = ui.panel.onRefresh(
  () => {
    if (disposed) return;
    const data = report();
    ui.text(
      "metrics",
      JSON.stringify(
        { frame: data.frame, ao: data.ao, refinement: data.refinement?.phase, diagnostics: data.diagnostics },
        null,
        2
      )
    );
  },
  { folder: ui.section("Diagnostics"), intervalMs: 1000 }
);
window.addEventListener("resize", resize);
window.addEventListener(
  "pagehide",
  () => {
    void release().catch(console.error);
  },
  { once: true }
);
// Validation-only callback: pause RAF while diagnostics observe the real scene.
// Algorithms and diagnostic pipelines remain in validation/, outside this example.
async function inspect<T>(
  diagnostic: (renderer: Renderer, renderOnce: () => void, camera: PerspectiveCamera) => Promise<T>
): Promise<T> {
  if (!renderer || !ready || disposed) throw new Error("AO diagnostics require a ready scene");
  cancelAnimationFrame(raf);
  try {
    return await diagnostic(renderer, () => renderer!.render(scene, camera, 1 / 60), camera);
  } finally {
    if (!disposed) {
      lastTime = performance.now();
      raf = requestAnimationFrame(frame);
    }
  }
}
if (new URLSearchParams(location.search).get("devtools") === "1") {
  Object.assign(window, {
    rendererDevTools: createDevToolsHost({
      renderer: () => renderer,
      report,
      release,
      closeView: () => {
        void release().catch(console.error);
      },
      setCamera(position, target, cut) {
        camera.position.set(...position);
        orbit.target.set(...target);
        orbit.reset();
        camera.update();
        if (cut) renderer?.invalidateTemporalHistory();
      }
    })
  });
}
Object.assign(window, { __aoLab: { report, status, dispose: release, inspect } });
void start()
  .then(() => {
    observeRendererControls(ui, () => renderer);
    mountLibraryPanel({
      id: "xegtao-lab",
      panel: ui.panel,
      ui,
      renderer: () => renderer,
      scene: () => scene,
      camera,
      controls: () => orbit,
      canvas,
      modules: ["ao"],
      physicalSky: true,
      nativeBaseline: false,
      resetCamera: resetCamera,
      release: release,
      report: report,
      framing: () => cooked?.framing
    });
  })
  .catch(fail);

window.addEventListener("pagehide", () => ui.dispose(), { once: true });
