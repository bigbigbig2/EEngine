import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel, framingFromBounds } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import {
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  Texture,
  TextureImage,
  type PhysicalLightingDiagnostic,
  type RenderDebugViewName
} from "../../../engine/src/index.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { PANEL } from "./panel.ts";
import {
  createGiLabScene,
  GI_LAB_VIEWS,
  sampleGiLabMotion,
  type GiLabDynamicState,
  type GiLabLightColor,
  type GiLabMotionMode,
  type GiLabViewId
} from "./scene.ts";

const query = new URLSearchParams(location.search);
const boolParam = (key: string, fallback: boolean): boolean => {
  const raw = query.get(key);
  if (raw === null) return fallback;
  return raw !== "0" && raw.toLowerCase() !== "false";
};
const initialPaused = query.has("paused");
const enableDevTools = boolParam("devtools", true);
const initialProfile = query.get("profile") === "quality" ? "quality" : "performance";
const initialAutoExposure = (query.get("exposure") ?? "fixed") === "auto";
const initialFixedExposure = Number(query.get("fixedExposure") ?? 3.2);
const initialView = (query.get("view") && query.get("view")! in GI_LAB_VIEWS
  ? query.get("view")
  : "cornell") as GiLabViewId;

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "procedural",
  scene: () => scene
});
const ui = new ExampleControls(PANEL);

const { scene, meshCount, updateDynamic, bounds } = createGiLabScene();
const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 160;
camera.fovDegrees = 48;

const controls = new FirstPersonControls(camera, canvas);
controls.movementSpeed = 4.0;
controls.lookSpeed = 0.16;
controls.dampingFactor = 1;

function neutralAuthoredEnvironment(): Texture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  // Subtle linear 0.08 constant authored environment for the "authored" Cornell preset.
  sampler.data.fill(0x2d1f);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}
scene.lights.environment = neutralAuthoredEnvironment();

let renderer: Renderer | undefined;
let disposed = false;
let ready = false;
let paused = initialPaused;
let failure: string | null = null;
let rafId = 0;
let lastTime = performance.now();
let simSeconds = 0;
let currentView: GiLabViewId = initialView;
let disposeDevTools: (() => void) | undefined;
let releasePromise: Promise<void> | undefined;
let prevFpsTime = performance.now();
let prevFpsFrame = 0;
let submittedFps = 0;
const gpuErrors: string[] = [];
const events = new AbortController();

function sunDirectionFromAngles(elevationDeg: number, azimuthDeg: number): [number, number, number] {
  const elev = (elevationDeg * Math.PI) / 180;
  const azim = (azimuthDeg * Math.PI) / 180;
  const cosE = Math.cos(elev);
  return [Math.sin(azim) * cosE, Math.sin(elev), Math.cos(azim) * cosE];
}

let specularRibbonSweep = false;

function readDynamicState(): GiLabDynamicState {
  return {
    shutterOpen: Number(ui.value("shutter-open")),
    shutterAuto: ui.flag("shutter-auto"),
    movingBox: ui.flag("moving-box"),
    alcoveLightEnabled: ui.flag("alcove-light"),
    alcoveLightOrbit: ui.flag("alcove-light-orbit"),
    alcoveLightColor: (ui.value("alcove-light-color") as GiLabLightColor) || "warm",
    alcoveLightIntensity: Number(ui.value("alcove-light-intensity")),
    emissivePanel: ui.flag("emissive-panel"),
    specularRibbonSweep
  };
}

function setCamera(position: readonly number[], target: readonly number[], cut = true): void {
  controls.stop();
  camera.position.set(position[0]!, position[1]!, position[2]!);
  camera.lookAt({ x: target[0]!, y: target[1]!, z: target[2]! });
  controls.setOrientation();
  camera.update();
  if (cut) renderer?.invalidateTemporalHistory();
}

function applyView(id: GiLabViewId): void {
  const pose = GI_LAB_VIEWS[id];
  if (!pose) return;
  currentView = id;
  if (ui.value("camera-preset") !== id) ui.set("camera-preset", id);
  if (ui.value("motion-mode") !== "off") ui.set("motion-mode", "off");
  setCamera(pose.position, pose.target, true);
}

function applySunFromControls(): void {
  const preset = ui.value("lighting-preset");
  const elev = Number(ui.value("sun-elevation"));
  const azim = Number(ui.value("sun-azimuth"));
  const intensity = Number(ui.value("sun-intensity"));
  const skyScale = Number(ui.value("sky-scale"));
  const skyIblScale = Number(ui.value("sky-ibl-scale"));
  const dir = sunDirectionFromAngles(elev, azim);
  if (preset === "authored") {
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(intensity > 0.001);
    scene.physical_environment.setSun(dir, [intensity * 2.2, intensity * 2.15, intensity * 2.05]);
  } else {
    scene.physical_environment.setSource("physical");
    const solarOn = intensity > 0.001 && preset !== "local-only" && preset !== "emissive-only";
    scene.physical_environment.setSolarEnabled(solarOn);
    scene.physical_environment.setSun(dir, [1.474 * intensity, 1.8504 * intensity, 1.91198 * intensity]);
    scene.physical_environment.setSkyLuminanceScale(skyScale);
    scene.physical_environment.setSkyIblScale(skyIblScale);
  }
  scene.physical_environment.setLightingDiagnostic(
    (ui.value("lighting-contribution") as PhysicalLightingDiagnostic) || "all",
    false
  );
}

function applyLightingPreset(preset: string): void {
  if (preset === "noon") {
    ui.set("sun-elevation", "52");
    ui.set("sun-azimuth", "64");
    ui.set("sun-intensity", "2.5");
    ui.set("sky-scale", "2.4");
    ui.set("alcove-light", true);
    ui.set("emissive-panel", true);
  } else if (preset === "sunset") {
    ui.set("sun-elevation", "12");
    ui.set("sun-azimuth", "58");
    ui.set("sun-intensity", "3.0");
    ui.set("sky-scale", "1.6");
    ui.set("alcove-light", true);
    ui.set("emissive-panel", true);
  } else if (preset === "overcast") {
    ui.set("sun-elevation", "55");
    ui.set("sun-azimuth", "15");
    ui.set("sun-intensity", "0.3");
    ui.set("sky-scale", "3.5");
    ui.set("alcove-light", false);
    ui.set("emissive-panel", true);
  } else if (preset === "local-only") {
    ui.set("sun-intensity", "0");
    ui.set("sky-scale", "0.05");
    ui.set("alcove-light", true);
    ui.set("alcove-light-intensity", "26");
    ui.set("emissive-panel", false);
    ui.set("shutter-open", "0");
  } else if (preset === "emissive-only") {
    ui.set("sun-intensity", "0");
    ui.set("sky-scale", "0.02");
    ui.set("alcove-light", false);
    ui.set("emissive-panel", true);
    ui.set("shutter-open", "0");
  } else if (preset === "authored") {
    ui.set("sun-elevation", "48");
    ui.set("sun-azimuth", "25");
    ui.set("sun-intensity", "1.8");
    ui.set("alcove-light", true);
    ui.set("emissive-panel", true);
  }
  applySunFromControls();
  updateDynamic(simSeconds, readDynamicState());
}

function applyRenderControls(): void {
  if (!renderer || disposed) return;
  renderer.render_debug_view = ui.value("debug-view") as RenderDebugViewName;
  renderer.setGlobalIlluminationSettings({
    contactOcclusion: Math.max(0, Math.min(1, Number(ui.value("gi-contact-ao"))))
  });
  renderer.packed_visibility_sse_threshold = Math.max(0.1, Number(ui.value("lod-sse")));
  renderer.fsr3_enabled = ui.flag("fsr3");
  renderer.temporal_jitter_enabled = ui.flag("fsr3") && ui.flag("jitter");
  if (!initialAutoExposure) {
    renderer.setFixedExposure(Math.max(0.1, Math.min(64, Number(ui.value("fixed-exposure")))));
  }
}

function resize(): void {
  if (!renderer || disposed) return;
  const width = Math.max(320, window.innerWidth);
  const height = Math.max(240, window.innerHeight);
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function stepOneFrame(dt: number): void {
  if (!renderer || disposed) return;
  simSeconds += dt;
  updateDynamic(simSeconds, readDynamicState());
  const motionMode = ui.value("motion-mode") as GiLabMotionMode;
  if (motionMode !== "off") {
    const pose = sampleGiLabMotion(motionMode, simSeconds);
    setCamera(pose.position, pose.target, false);
  } else {
    controls.update(dt);
    camera.update();
  }
  renderer.render(scene, camera, dt);
}

function loop(now: number): void {
  rafId = requestAnimationFrame(loop);
  if (disposed || !renderer || !ready) return;
  const dt = Math.min(Math.max((now - lastTime) / 1000, 0), 0.1);
  lastTime = now;
  if (paused || !allowPanelFrame(renderer)) return;
  stepOneFrame(dt);
}

function report() {
  const gi = renderer?.globalIlluminationEvidence(scene) ?? null;
  return {
    ready,
    paused,
    disposed,
    failure,
    frame: renderer?.frame_count ?? 0,
    fps: Number(submittedFps.toFixed(1)),
    view: currentView,
    motionMode: ui.value("motion-mode"),
    lightingPreset: ui.value("lighting-preset"),
    debugView: renderer?.render_debug_view ?? "none",
    meshCount,
    gi,
    resolution: renderer?.resolutionEvidence() ?? null,
    gpuErrors: [...gpuErrors]
  };
}

function fail(error: unknown): void {
  failure =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : String(error);
  loader.fail(error);
  phaseEl.textContent = failure;
  console.error(error);
}

async function release(): Promise<void> {
  if (releasePromise) return releasePromise;
  disposed = true;
  ready = false;
  cancelAnimationFrame(rafId);
  events.abort();
  disposeDevTools?.();
  releasePromise = (async () => {
    try {
      renderer?.destroy();
    } finally {
      renderer = undefined;
      phaseEl.textContent = "Released";
    }
  })();
  return releasePromise;
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!navigator.gpu || !context) throw new Error("当前浏览器不支持 WebGPU");

  const giEnabled = boolParam("gi", true);
  const vsmEnabled = boolParam("vsm", true);
  const aoEnabled = boolParam("ao", true);
  const ssrEnabled = boolParam("ssr", true);

  ui.set("lod-sse", "0.1");
  ui.set("fixed-exposure", String(initialFixedExposure));
  ui.set("camera-preset", initialView);

  renderer = new Renderer({
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: vsmEnabled,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { ...AO_DEMO_PRESET, enabled: aoEnabled },
    screenSpaceReflections: { ...SSSR_KITCHEN_PRESET, enabled: ssrEnabled },
    globalIllumination: globalIlluminationSettings({ enabled: giEnabled, profile: initialProfile }),
    autoExposure: initialAutoExposure,
    fixedExposure: Math.max(0.1, Math.min(64, initialFixedExposure)),
    renderScale: 1
  });
  await loader.initialize(renderer, { context });
  renderer.device.addEventListener("uncapturederror", (event) => {
    gpuErrors.push(event.error.message);
    fail(event.error);
  });
  if (vsmEnabled) {
    renderer.setVsmSettings({
      ...VSM_DEMO_PRESET,
      depthBiasTexels: 1.2,
      angularBiasTexels: 0.35,
      dirtyPageBudget: 256
    });
  }
  renderer.packed_visibility_sse_threshold = 0.1;
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");

  applyLightingPreset(ui.value("lighting-preset"));
  applyRenderControls();
  resize();
  await loader.prepare(renderer, scene);
  applyView(initialView);

  if (enableDevTools) {
    disposeDevTools = await mountDemoDevTools(renderer);
  }

  observeRendererControls(ui, () => renderer);
  mountLibraryPanel({
    id: "gi-lab",
    panel: ui.panel,
    ui,
    renderer: () => renderer,
    scene: () => scene,
    camera,
    controls: () => controls,
    canvas,
    framing: () => framingFromBounds(bounds),
    modules: ["gi", "vsm", "ao", "sssr"],
    physicalSky: true,
    nativeBaseline: false,
    resetCamera: () => applyView(currentView),
    release,
    report
  });

  // Live GI telemetry note inside the panel's diagnostics folder
  const diagFolder = ui.panel.group("诊断", "GI 实时遥测");
  const telemetryNote = ui.panel.note(diagFolder, "正在准备 GI 世界…");
  ui.panel.onRefresh(
    () => {
      if (!renderer || disposed) return;
      const now = performance.now();
      const dtMs = Math.max(1, now - prevFpsTime);
      submittedFps = ((renderer.frame_count - prevFpsFrame) * 1000) / dtMs;
      prevFpsFrame = renderer.frame_count;
      prevFpsTime = now;
      const gi = renderer.globalIlluminationEvidence(scene);
      if (!gi) {
        telemetryNote.textContent = `${submittedFps.toFixed(1)} FPS · GI 已关闭 · ${meshCount} 网格`;
        return;
      }
      const mb = ((gi.worldBytes + gi.screenBytes) / (1024 * 1024)).toFixed(1);
      telemetryNote.textContent = [
        `${submittedFps.toFixed(1)} FPS · ${gi.worldReady ? "GI 就绪" : "GI 构建中"} (${gi.profile}) · ${mb} MiB`,
        `SDF 局部失效: ${gi.worldSdf?.localTilesInvalidated ?? 0} · 全清: ${gi.changeCounters?.clears ?? 0} · 动态体: ${gi.dynamicClassifier?.dynamicCount ?? 0}`,
        `LightGrid: ${gi.lightGrid?.lightCount ?? 0} 灯 · Screen Views: ${gi.screens} · GPU错: ${gpuErrors.length}`
      ].join("\n");
    },
    { folder: diagFolder, intervalMs: 500 }
  );

  // Wire custom panel controls
  ui.onChange("camera-preset", () => applyView(ui.value("camera-preset") as GiLabViewId));
  ui.onChange("lighting-preset", () => applyLightingPreset(ui.value("lighting-preset")));
  for (const key of ["sun-elevation", "sun-azimuth", "sun-intensity", "sky-scale", "sky-ibl-scale", "lighting-contribution"]) {
    ui.onChange(key, () => applySunFromControls());
  }
  for (const key of [
    "shutter-open",
    "shutter-auto",
    "moving-box",
    "alcove-light",
    "alcove-light-orbit",
    "alcove-light-color",
    "alcove-light-intensity",
    "emissive-panel"
  ]) {
    ui.onChange(key, () => updateDynamic(simSeconds, readDynamicState()));
  }
  for (const key of [
    "debug-view",
    "gi-contact-ao",
    "lod-sse",
    "fsr3",
    "jitter",
    "fixed-exposure"
  ]) {
    ui.onChange(key, () => applyRenderControls());
  }
  ui.onAction("invalidate-gi-history", () => {
    renderer?.invalidateTemporalHistory();
  });
  ui.onAction("reset-camera", () => applyView(currentView));
  ui.onAction("dispose", () => {
    void release().catch(console.error);
  });

  ready = true;
  phaseEl.textContent = "Ready";
  lastTime = performance.now();
  rafId = requestAnimationFrame(loop);
}

// Automation & interactive inspection hook
Object.assign(window, {
  giLab: {
    report,
    setView: applyView,
    setCamera,
    setLightPreset: (preset: string) => {
      ui.set("lighting-preset", preset);
      applyLightingPreset(preset);
    },
    setMotion: (mode: GiLabMotionMode) => ui.set("motion-mode", mode),
    setDebugView: (view: RenderDebugViewName) => {
      ui.set("debug-view", view);
      applyRenderControls();
    },
    setLightingContribution: (mode: PhysicalLightingDiagnostic) => {
      ui.set("lighting-contribution", mode);
      applySunFromControls();
    },
    setShutter: (open: number) => {
      ui.set("shutter-auto", false);
      ui.set("shutter-open", String(open));
      updateDynamic(simSeconds, readDynamicState());
    },
    /** Diagnostics: toggle the animated scene content (skylight shutter, orbiting box/light, specular ribbon) deterministically. */
    setDynamics: (patch: {
      shutterAuto?: boolean;
      movingBox?: boolean;
      alcoveLightOrbit?: boolean;
      specularRibbonSweep?: boolean;
    }) => {
      if (patch.shutterAuto !== undefined) ui.set("shutter-auto", patch.shutterAuto);
      if (patch.movingBox !== undefined) ui.set("moving-box", patch.movingBox);
      if (patch.alcoveLightOrbit !== undefined) ui.set("alcove-light-orbit", patch.alcoveLightOrbit);
      if (patch.specularRibbonSweep !== undefined) specularRibbonSweep = patch.specularRibbonSweep;
      updateDynamic(simSeconds, readDynamicState());
    },
    views: GI_LAB_VIEWS,
    frames: (count = 1, dt = 1 / 60) => {
      if (!ready || !paused) throw new Error("frames requires a ready paused giLab");
      for (let i = 0; i < count; i++) stepOneFrame(dt);
    },
    release
  }
});

canvas.addEventListener(
  "pointerdown",
  () => {
    if (ui.value("motion-mode") !== "off") ui.set("motion-mode", "off");
    controls.enabled = true;
    canvas.focus();
  },
  { capture: true, signal: events.signal }
);
window.addEventListener("resize", resize, { signal: events.signal });
window.addEventListener(
  "keydown",
  (event) => {
    if ((event.target as HTMLElement)?.matches("input, select, textarea")) return;
    if (event.code === "KeyH" && !event.repeat) ui.panel.toggleCollapsed();
    const digits: Record<string, GiLabViewId> = {
      Digit1: "cornell",
      Digit2: "alcove",
      Digit3: "specular",
      Digit4: "pillars",
      Digit5: "thinwall",
      Digit6: "shutter"
    };
    const next = digits[event.code];
    if (next && !event.repeat) applyView(next);
  },
  { signal: events.signal }
);
window.addEventListener("pagehide", () => {
  ui.dispose();
  void release().catch(console.error);
}, { once: true });

void start().catch(fail);
