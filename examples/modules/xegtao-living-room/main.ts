import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { createDevToolsHost } from "../../shared/devtools-host.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { PANEL } from "./panel.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import {
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  RenderDebugView,
  TextureImage,
  Texture,
  type PhysicalLightingDiagnostic
} from "../../../engine/src/index.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { getRenderDebugViewStatus } from "../../../engine/src/debug/RenderDebugView.ts";
import { loadCookedScene } from "../../lib/cooked-scene";
import { exampleImageKernels } from "../../shared/image-kernels";
import { configureLabMaterials } from "./materials";
import { configureAoLightingMaterialProbe } from "../../shared/ao-lighting-material-probe";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "cooked",
  scene: () => scene
});
const ui = new ExampleControls(PANEL);

interface SceneInfo {
  sourceSha256: string;
  cookedSourceSha256: string;
  metersPerWorldUnit: number;
  bounds: { min: number[]; max: number[]; size: number[] };
  camera: {
    position: [number, number, number];
    target: [number, number, number];
    fovDegrees: number;
    near: number;
    far: number;
  };
}

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing living-room element #${id}`);
  return value as T;
}

const canvas = element<HTMLCanvasElement>("viewport");
const scene = new Scene();
const camera = new PerspectiveCamera();
const controls = new FirstPersonControls(camera, canvas);
controls.dampingFactor = 1;
controls.enableSpeedWheel = false;
const abort = new AbortController();
const events = new AbortController();
let renderer: Renderer | undefined;
let initializing: Promise<void> | undefined;
let initialized = false;
let loading: ReturnType<typeof loadCookedScene> | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let sceneInfo: SceneInfo | undefined;
let setClay: ((value: boolean) => void) | undefined;
let raf = 0;
let lastTime = 0;
let ready = false;
let disposed = false;
let failure: string | null = null;
let releasePromise: Promise<void> | undefined;
let disposeDevTools: (() => void) | undefined;
let settingsFrame = 0;
let pendingCapture = false;
let lastCapture: ReturnType<typeof report> | undefined;
const gpuErrors: string[] = [];
const base = "/modules/xegtao-living-room/assets/";

function neutralEnvironment(): Texture {
  // A constant octahedral radiance field needs no external HDR or sky effect.
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(0x3c00); // binary16 1.0, including alpha.
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}
scene.lights.environment = neutralEnvironment();

function resetCamera(): void {
  if (!sceneInfo) return;
  const initial = sceneInfo.camera;
  camera.fovDegrees = 45;
  camera.near = initial.near;
  camera.far = initial.far;
  camera.position.set(...initial.position);
  controls.lookAt(...initial.target);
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

function applySettings(): void {
  if (!renderer || disposed) return;
  if (!ui.validate("settings")) return;
  const view = ui.value("view");
  const normalColor =
    view === "clay" || view === "material" || view === RenderDebugView.AmbientOcclusionTemporal;
  const enabled = ui.flag("enabled");
  const active = enabled && Number(ui.value("strength")) > 0;
  // Inputs/intermediates do not exist when AO is inactive. Final AO has a
  // deliberate neutral-white path, which remains useful for ON/OFF checks.
  if (!active && view.startsWith("ao-")) ui.set("view", RenderDebugView.AmbientOcclusion);
  for (const option of ui.options("view")) {
    option.disabled = !active && option.value.startsWith("ao-");
  }
  const selectedView = ui.value("view");
  setClay?.(selectedView !== "material");
  renderer.setAmbientOcclusionSettings({
    enabled,
    radiusMeters: Number(ui.value("radius")),
    metersPerWorldUnit: Number(ui.value("scale")),
    mode: ui.value("ao-mode") as "performance" | "fast" | "directional" | "reference",
    strength: Number(ui.value("strength")),
    finalValuePower: Number(ui.value("power"))
  });
  const temporal = normalColor && ui.flag("temporal");
  renderer.fsr3_enabled = temporal;
  renderer.temporal_jitter_enabled = temporal;
  renderer.render_debug_view =
    selectedView === "clay" || selectedView === "material"
      ? RenderDebugView.None
      : (selectedView as RenderDebugView);
  renderer.setFixedExposure(Number(ui.value("exposure")));
  renderer.setScreenSpaceReflectionsSettings({ enabled: ui.flag("ssr") });
  scene.physical_environment.setLightingDiagnostic(
    ui.value("lighting-contribution") as PhysicalLightingDiagnostic,
    false
  );
  renderer.invalidateTemporalHistory();
  ui.disable("temporal", !normalColor);
  ui.text(
    "temporal-note",
    !normalColor
      ? "生产 AO 诊断 · Scalar 独立历史 / 无颜色时域重建"
      : temporal
        ? "FSR3 Native AA · 原生输入 / 输出分辨率，相机抖动开启"
        : "关闭 · 原生分辨率 / 无抖动"
  );
  ui.text(
    "hint",
    selectedView === "clay"
      ? "浅灰白模 + 均匀中性环境光；无贴图纹理、高光或自发光干扰。"
      : selectedView === "material"
        ? "原材质观察：4 个透射材质已关闭透射。方向性 AO 消费于环境漫反射、Base/Coat 镜面与逐光源 micro-shadow；不乘最终颜色或自发光，不替代几何阴影。"
        : getRenderDebugViewStatus(renderer.render_debug_view).reason
  );
  ui.text("radius-value", `${Number(ui.value("radius")).toFixed(2)} m`);
  settingsFrame = renderer.frame_count;
  ready = false;
  element("phase").textContent = "正在准备当前视图";
}

function report() {
  return {
    ready,
    disposed,
    failure,
    source: "living_room_2_extended.glb / offline cooked",
    sourceInfo: sceneInfo ?? null,
    sourceIdentity: cooked?.manifest.source ?? null,
    cook: cooked?.manifest.evidence ?? null,
    frame: renderer?.frame_count ?? 0,
    settingsFrame,
    view: ui.value("view"),
    camera: {
      position: camera.position.toArray(),
      forward: camera.forward.toArray(),
      matrix: Array.from(camera.worldMatrix),
      fovDegrees: camera.fovDegrees,
      near: camera.near,
      far: camera.far
    },
    ao: renderer?.ambientOcclusionSettings ?? null,
    reflections: renderer?.screenSpaceReflectionsSettings ?? null,
    lighting: scene.physical_environment.lightingDiagnostic,
    fixedExposure: Number(ui.value("exposure")),
    viewport: { width: canvas.width, height: canvas.height, devicePixelRatio },
    resolution: initialized && !disposed ? (renderer?.resolutionEvidence() ?? null) : null,
    temporal: initialized && !disposed ? (renderer?.temporalHistoryEvidence() ?? null) : null,
    temporalRequested: ui.flag("temporal"),
    adapter: initialized ? (renderer?.adapter_info ?? null) : null,
    refinement: initialized && !disposed ? (renderer?.sceneRefinementEvidence(scene) ?? null) : null,
    memory: initialized && !disposed ? (renderer?.memoryEvidence() ?? null) : null,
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
  loader.cancel();
  return (releasePromise ??= (async () => {
    disposed = true;
    ui.dispose();
    ready = false;
    cancelAnimationFrame(raf);
    metricsTimer();
    abort.abort();
    events.abort();
    controls.dispose();
    disposeDevTools?.();
    disposeDevTools = undefined;
    ui.disable("settings", true);
    if (initializing) await initializing.catch(() => undefined);
    if (loading) await loading.catch(() => undefined);
    try {
      if (initialized) await renderer?.releaseScene(scene);
    } finally {
      cooked?.dispose();
      cooked = undefined;
      setClay = undefined;
      renderer?.destroy();
      renderer = undefined;
      element("phase").textContent = failure ? "失败 · 已释放" : "已释放";
    }
  })());
}

function fail(error: unknown): void {
  loader.fail(error);
  if (disposed) return;
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  ui.text("error", failure);
  console.error(error);
  void release().catch((releaseError) => {
    ui.text("error", ui.text("error") + `\n释放失败：${String(releaseError)}`);
    console.error(releaseError);
  });
}

function frame(time: number): void {
  if (!renderer || disposed) return;
  try {
    const delta = lastTime === 0 ? 1 / 60 : Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
    lastTime = time;
    controls.update(delta);
    const before = renderer.frame_count;
    if (allowPanelFrame(renderer)) renderer.render(scene, camera, delta);
    if (renderer.deviceLost) throw new Error("WebGPU device lost");
    const submitted = renderer.frame_count > before;
    if (
      submitted &&
      renderer.frame_count > settingsFrame + 2 &&
      renderer.sceneRefinementEvidence(scene)?.phase === "view-settled"
    ) {
      ready = true;
      element("phase").textContent = "就绪 · 完整客厅";
    }
    if (pendingCapture && ready && submitted) {
      pendingCapture = false;
      lastCapture = report();
      const captureFrame = lastCapture.frame;
      const captureView = lastCapture.view;
      canvas.toBlob((blob) => {
        if (disposed) return;
        if (!blob) {
          fail(new Error("PNG capture failed"));
          return;
        }
        download(blob, `xegtao-${captureView}-frame-${captureFrame}.png`);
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
  const infoResponse = await fetch(base + "scene-info.json", { signal: abort.signal });
  if (!infoResponse.ok) throw new Error("缺少离线客厅资源，请先运行 npm run cook:ao-room");
  sceneInfo = (await infoResponse.json()) as SceneInfo;
  ui.set("scale", String(sceneInfo.metersPerWorldUnit));
  const imageTextureKernels = await loader.task("environment", "读取并校验本地图像处理内核", () =>
    exampleImageKernels()
  );
  if (disposed) return;
  renderer = new Renderer({
    devtoolsBudget:
      new URLSearchParams(location.search).get("devtools") === "1"
        ? (await import("../../shared/devtools-host")).DEMO_CAPTURE_BUDGET
        : undefined,
    imageTextureKernels,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: false,
    enablePhysicalEnvironment: false,
    autoExposure: false,
    fixedExposure: 1,
    renderScale: 1,
    ambientOcclusion: { enabled: true, mode: "fast", radiusMeters: 0.5 },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false }
  });
  initializing = loader.initialize(renderer, { context }).then(() => {
    initialized = true;
  });
  await initializing;
  if (disposed) return;
  renderer.device.addEventListener(
    "uncapturederror",
    (event) => {
      if (gpuErrors.length < 64) gpuErrors.push(event.error.message);
      fail(new Error(event.error.message));
    },
    { signal: events.signal }
  );
  renderer.pixel_ratio = 1;
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  resize();
  resetCamera();
  controls.movementSpeed = 1.5 / sceneInfo.metersPerWorldUnit;
  applySettings();
  const materialUpdates: ((enabled: boolean) => void)[] = [];
  setClay = (enabled) => {
    for (const update of materialUpdates) update(enabled);
  };
  loading = loadCookedScene(
    renderer,
    scene,
    new URL(base + "cooked/", location.href).href,
    abort.signal,
    (message) => {
      element("phase").textContent = message;
    },
    128 * 1024 ** 2,
    (materials) => {
      const update = configureLabMaterials(materials);
      materialUpdates.push(update);
      update(ui.value("view") !== "material");
      if (new URLSearchParams(location.search).get("aoLightingMaterialProbe") === "1") {
        configureAoLightingMaterialProbe(materials);
      }
    }
  );
  cooked = await loading;
  if (disposed) return;
  if (cooked.manifest.source.sha256 !== sceneInfo.cookedSourceSha256)
    throw new Error("Camera metadata and cooked model source differ");
  ui.disable("settings", false);
  applySettings();
  // Heavy diagnostics are explicit; the observation page itself remains small.
  if (new URLSearchParams(location.search).get("devtools") === "1") {
    const { mountDemoDevTools } = await import("../../shared/devtools-host");
    if (!disposed) {
      const disposeUi = await mountDemoDevTools(renderer);
      if (disposed) disposeUi();
      else disposeDevTools = disposeUi;
    }
  }
  if (!disposed) raf = requestAnimationFrame(frame);
}

function on(id: string, action: () => void, event = "click"): void {
  if (event === "click") ui.onAction(id, action);
  else ui.onChange(id, action);
}
for (const id of [
  "view",
  "enabled",
  "ao-mode",
  "temporal",
  "ssr",
  "lighting-contribution",
  "scale",
  "strength",
  "power",
  "exposure"
]) {
  on(id, applySettings, "change");
}
on("radius", applySettings, "input");
for (const key of ui.keys())
  if (key.startsWith("radius-preset-"))
    ui.onAction(key, () => {
      ui.set("radius", key.slice(14));
      applySettings();
    });
on("reset-camera", resetCamera);
on("reset-settings", () => {
  ui.set("view", "clay");
  ui.set("ao-mode", "fast");
  ui.set("enabled", true);
  ui.set("temporal", false);
  for (const [id, value] of Object.entries({
    radius: 0.5,
    scale: sceneInfo?.metersPerWorldUnit ?? 1,
    strength: 1,
    power: 2.2,
    exposure: 1
  })) {
    ui.set(id, String(value));
  }
  applySettings();
});
on("capture", () => {
  if (!ready) return;
  controls.stop();
  pendingCapture = true;
});
on("export", () => {
  const snapshot = lastCapture ?? report();
  download(
    new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" }),
    `xegtao-${snapshot.view}-frame-${snapshot.frame}.json`
  );
});
on("dispose", () => {
  void release().catch(console.error);
});
function togglePanel(): void {
  ui.panel.toggleCollapsed();
}
window.addEventListener(
  "keydown",
  (event) => {
    if ((event.target as HTMLElement)?.matches("input, select, textarea")) return;
    if (event.code === "KeyH" && !event.repeat) togglePanel();
  },
  { signal: events.signal }
);
canvas.addEventListener(
  "pointerdown",
  () => {
    controls.enabled = true;
    canvas.focus();
  },
  { capture: true, signal: events.signal }
);

window.addEventListener("resize", resize, { signal: events.signal });
window.addEventListener(
  "pagehide",
  () => {
    void release().catch(console.error);
  },
  { once: true, signal: events.signal }
);
ui.watch("capture", () => ui.disable("capture", !ready));
const metricsTimer = ui.panel.onRefresh(
  () => {
    if (!renderer || !initialized || disposed || !cooked) return;
    const resolution = renderer.resolutionEvidence();
    ui.text(
      "metrics",
      JSON.stringify(
        {
          frame: renderer.frame_count,
          resolution,
          source: cooked.manifest.source,
          bounds: sceneInfo?.bounds,
          geometryCapacityMiB: 128,
          refinement: renderer.sceneRefinementEvidence(scene)?.phase,
          gpuErrors
        },
        null,
        2
      )
    );
  },
  { folder: ui.section("Diagnostics"), intervalMs: 1000 }
);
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
        controls.lookAt(...target);
        controls.stop();
        camera.update();
        if (cut) renderer?.invalidateTemporalHistory();
      }
    })
  });
}
Object.assign(window, { __aoRoom: { report, dispose: release } });
if (new URLSearchParams(location.search).get("aoLightingValidation") === "1") {
  Object.assign(window, { __aoLightingValidation: { renderer: () => renderer, scene } });
}
void start()
  .then(() => {
    observeRendererControls(ui, () => renderer);
    mountLibraryPanel({
      id: "xegtao-living-room",
      panel: ui.panel,
      ui,
      renderer: () => renderer,
      scene: () => scene,
      camera,
      controls: () => controls,
      canvas,
      modules: ["ao", "sssr"],
      physicalSky: false,
      nativeBaseline: false,
      resetCamera: resetCamera,
      release: release,
      report: report,
      framing: () => cooked?.framing
    });
  })
  .catch(fail);

window.addEventListener("pagehide", () => ui.dispose(), { once: true });
