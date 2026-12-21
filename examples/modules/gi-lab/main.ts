import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel, framingFromBounds } from "../../shared/panel-runtime.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { RANGE_CALIBRATION_VSM_SETTINGS } from "../../shared/range-hud.ts";
import {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  Texture,
  TextureImage,
  type PhysicalLightingDiagnostic,
  type RenderDebugViewName
} from "../../../engine/src/index.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { globalIlluminationSettings } from "../../../engine/src/render/gi/GlobalIlluminationSettings.ts";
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
  return raw === null ? fallback : raw !== "0" && raw.toLowerCase() !== "false";
};
const initialPaused = query.has("paused");
const enableDevTools = boolParam("devtools", true);
const initialProfile = query.get("profile") === "quality" ? "quality" : "performance";
const initialAutoExposure = (query.get("exposure") ?? "fixed") === "auto";
const initialFixedExposure = Math.max(0.1, Math.min(64, Number(query.get("fixedExposure") ?? 3.2)));
const initialView = (
  query.get("view") && query.get("view")! in GI_LAB_VIEWS ? query.get("view") : "cornell"
) as GiLabViewId;

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const { scene, meshCount, updateDynamic, bounds } = createGiLabScene();
const loader = new ExampleLoadingScreen({ name: document.title, mode: "procedural", scene: () => scene });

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
  sampler.data.fill(0x2d1f);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}
scene.lights.environment = neutralAuthoredEnvironment();

const state = {
  view: initialView as GiLabViewId,
  motionMode: "off" as GiLabMotionMode,
  lightingPreset: "noon",
  lightingContribution: "all" as PhysicalLightingDiagnostic,
  sunElevation: 52,
  sunAzimuth: 64,
  sunIntensity: 2.5,
  skyScale: 2.4,
  skyIblScale: 1.0,
  dynamic: {
    shutterOpen: 1.0,
    shutterAuto: false,
    movingBox: false,
    alcoveLightEnabled: true,
    alcoveLightOrbit: false,
    alcoveLightColor: "warm" as GiLabLightColor,
    alcoveLightIntensity: 18,
    emissivePanel: true,
    specularRibbonSweep: false
  } as GiLabDynamicState
};

let renderer: Renderer | undefined;
let panel: ExampleDebugPanel | undefined;
let disposed = false;
let ready = false;
let paused = initialPaused;
let failure: string | null = null;
let rafId = 0;
let lastTime = performance.now();
let simSeconds = 0;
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
  state.view = id;
  state.motionMode = "off";
  setCamera(pose.position, pose.target, true);
  panel?.invalidate();
}

function applySun(): void {
  const dir = sunDirectionFromAngles(state.sunElevation, state.sunAzimuth);
  if (state.lightingPreset === "authored") {
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(state.sunIntensity > 0.001);
    scene.physical_environment.setSun(dir, [
      state.sunIntensity * 2.2,
      state.sunIntensity * 2.15,
      state.sunIntensity * 2.05
    ]);
  } else {
    scene.physical_environment.setSource("physical");
    const solarOn =
      state.sunIntensity > 0.001 &&
      state.lightingPreset !== "local-only" &&
      state.lightingPreset !== "emissive-only";
    scene.physical_environment.setSolarEnabled(solarOn);
    scene.physical_environment.setSun(dir, [
      1.474 * state.sunIntensity,
      1.8504 * state.sunIntensity,
      1.91198 * state.sunIntensity
    ]);
    scene.physical_environment.setSkyLuminanceScale(state.skyScale);
    scene.physical_environment.setSkyIblScale(state.skyIblScale);
  }
  scene.physical_environment.setLightingDiagnostic(state.lightingContribution, false);
}

function applyLightingPreset(preset: string): void {
  state.lightingPreset = preset;
  if (preset === "noon") {
    state.sunElevation = 52;
    state.sunAzimuth = 64;
    state.sunIntensity = 2.5;
    state.skyScale = 2.4;
    state.dynamic.alcoveLightEnabled = true;
    state.dynamic.emissivePanel = true;
  } else if (preset === "sunset") {
    state.sunElevation = 12;
    state.sunAzimuth = 58;
    state.sunIntensity = 3.0;
    state.skyScale = 1.6;
    state.dynamic.alcoveLightEnabled = true;
    state.dynamic.emissivePanel = true;
  } else if (preset === "overcast") {
    state.sunElevation = 55;
    state.sunAzimuth = 15;
    state.sunIntensity = 0.3;
    state.skyScale = 3.5;
    state.dynamic.alcoveLightEnabled = false;
    state.dynamic.emissivePanel = true;
  } else if (preset === "local-only") {
    state.sunIntensity = 0;
    state.skyScale = 0.05;
    state.dynamic.alcoveLightEnabled = true;
    state.dynamic.alcoveLightIntensity = 26;
    state.dynamic.emissivePanel = false;
    state.dynamic.shutterOpen = 0;
  } else if (preset === "emissive-only") {
    state.sunIntensity = 0;
    state.skyScale = 0.02;
    state.dynamic.alcoveLightEnabled = false;
    state.dynamic.emissivePanel = true;
    state.dynamic.shutterOpen = 0;
  } else if (preset === "authored") {
    state.sunElevation = 48;
    state.sunAzimuth = 25;
    state.sunIntensity = 1.8;
    state.dynamic.alcoveLightEnabled = true;
    state.dynamic.emissivePanel = true;
  }
  applySun();
  updateDynamic(simSeconds, state.dynamic);
  panel?.invalidate();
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
  updateDynamic(simSeconds, state.dynamic);
  if (state.motionMode !== "off") {
    const pose = sampleGiLabMotion(state.motionMode, simSeconds);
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
  return {
    ready,
    paused,
    disposed,
    failure,
    frame: renderer?.frame_count ?? 0,
    fps: Number(submittedFps.toFixed(1)),
    view: state.view,
    motionMode: state.motionMode,
    lightingPreset: state.lightingPreset,
    debugView: renderer?.render_debug_view ?? "none",
    meshCount,
    gi: renderer?.globalIlluminationEvidence(scene) ?? null,
    resolution: renderer?.resolutionEvidence() ?? null,
    gpuErrors: [...gpuErrors]
  };
}

function fail(error: unknown): void {
  failure = error instanceof Error ? error.message : String(error);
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
  panel?.dispose();
  panel = undefined;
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

function buildPanel(): void {
  panel = new ExampleDebugPanel({
    title: "GI Lab · Cornell & 动态全局光照",
    subtitle: "G6 屏幕探针 + 稀疏 SDF/WRC 动态验证靶场"
  });
  panel.setEnabled(true);

  const viewChoices = (Object.keys(GI_LAB_VIEWS) as GiLabViewId[]).map((id) => ({
    value: id,
    label: GI_LAB_VIEWS[id].label
  }));

  const sceneFolder = panel.group("场景", "机位与压测", true);
  panel.bind(sceneFolder, {
    label: "自动相机轨迹",
    read: () => state.motionMode,
    write: (v) => {
      state.motionMode = v as GiLabMotionMode;
    },
    options: {
      options: [
        { value: "off", label: "手动控制（WASD + 鼠标）" },
        { value: "pillar-disocclusion", label: "绕柱 Disocclusion 压测" },
        { value: "fast-pan", label: "快速左右扫屏压测" },
        { value: "random-whip", label: "随机来回急甩压测" },
        { value: "orbit", label: "主厅环绕展示" }
      ]
    }
  });
  panel.bind(sceneFolder, {
    label: "光照预设",
    read: () => state.lightingPreset,
    write: (v) => applyLightingPreset(String(v)),
    options: {
      options: [
        { value: "noon", label: "正午物理太阳（暖溢色）" },
        { value: "sunset", label: "低角度黄昏（强色温变化）" },
        { value: "overcast", label: "高天空散射 / 弱太阳" },
        { value: "local-only", label: "关太阳 · 仅暗室局部光" },
        { value: "emissive-only", label: "关太阳 · 仅自发光面板" },
        { value: "authored", label: "经典 Authored 白光 Cornell" }
      ]
    }
  });
  panel.bind(sceneFolder, {
    label: "太阳高度角 (°)",
    read: () => state.sunElevation,
    write: (v) => {
      state.sunElevation = v;
      applySun();
    },
    options: { min: 4, max: 82, step: 1 }
  });
  panel.bind(sceneFolder, {
    label: "太阳方位角 (°)",
    read: () => state.sunAzimuth,
    write: (v) => {
      state.sunAzimuth = v;
      applySun();
    },
    options: { min: -180, max: 180, step: 2 }
  });
  panel.bind(sceneFolder, {
    label: "太阳强度",
    read: () => state.sunIntensity,
    write: (v) => {
      state.sunIntensity = v;
      applySun();
    },
    options: { min: 0, max: 5, step: 0.1 }
  });
  panel.bind(sceneFolder, {
    label: "天空亮度倍率",
    read: () => state.skyScale,
    write: (v) => {
      state.skyScale = v;
      applySun();
    },
    options: { min: 0, max: 6, step: 0.1 }
  });
  panel.bind(sceneFolder, {
    label: "天空 GI / IBL 倍率",
    read: () => state.skyIblScale,
    write: (v) => {
      state.skyIblScale = v;
      applySun();
    },
    options: { min: 0, max: 4, step: 0.05 }
  });

  const dynFolder = panel.group("场景", "动态几何与暗室光源", true);
  panel.bind(dynFolder, {
    label: "天窗挡板开度",
    read: () => state.dynamic.shutterOpen,
    write: (v) => {
      state.dynamic.shutterOpen = v;
      updateDynamic(simSeconds, state.dynamic);
    },
    options: { min: 0, max: 1, step: 0.02 }
  });
  panel.bind(dynFolder, {
    label: "天窗自动往复开合",
    read: () => state.dynamic.shutterAuto,
    write: (v) => {
      state.dynamic.shutterAuto = v;
      updateDynamic(simSeconds, state.dynamic);
    }
  });
  panel.bind(dynFolder, {
    label: "轨道移动彩色反弹盒",
    read: () => state.dynamic.movingBox,
    write: (v) => {
      state.dynamic.movingBox = v;
      updateDynamic(simSeconds, state.dynamic);
    }
  });
  panel.bind(dynFolder, {
    label: "暗室点光开关",
    read: () => state.dynamic.alcoveLightEnabled,
    write: (v) => {
      state.dynamic.alcoveLightEnabled = v;
      updateDynamic(simSeconds, state.dynamic);
    }
  });
  panel.bind(dynFolder, {
    label: "暗室点光巡游",
    read: () => state.dynamic.alcoveLightOrbit,
    write: (v) => {
      state.dynamic.alcoveLightOrbit = v;
      updateDynamic(simSeconds, state.dynamic);
    }
  });
  panel.bind(dynFolder, {
    label: "暗室点光颜色",
    read: () => state.dynamic.alcoveLightColor,
    write: (v) => {
      state.dynamic.alcoveLightColor = v as GiLabLightColor;
      updateDynamic(simSeconds, state.dynamic);
    },
    options: {
      options: [
        { value: "warm", label: "暖琥珀" },
        { value: "cyan", label: "青蓝" },
        { value: "magenta", label: "洋红" }
      ]
    }
  });
  panel.bind(dynFolder, {
    label: "暗室点光强度",
    read: () => state.dynamic.alcoveLightIntensity,
    write: (v) => {
      state.dynamic.alcoveLightIntensity = v;
      updateDynamic(simSeconds, state.dynamic);
    },
    options: { min: 0, max: 40, step: 1 }
  });
  panel.bind(dynFolder, {
    label: "暗室自发光灯牌",
    read: () => state.dynamic.emissivePanel,
    write: (v) => {
      state.dynamic.emissivePanel = v;
      updateDynamic(simSeconds, state.dynamic);
    }
  });
  panel.action(sceneFolder, "清除时域历史（观察收敛）", () => renderer?.invalidateTemporalHistory());

  mountLibraryPanel({
    id: "gi-lab",
    panel,
    renderer: () => renderer,
    scene: () => scene,
    camera,
    controls: () => controls,
    canvas,
    framing: () => framingFromBounds(bounds),
    cameraPresets: {
      label: "验证机位",
      choices: viewChoices,
      read: () => state.view,
      write: (v) => applyView(v as GiLabViewId)
    },
    modules: ["gi", "vsm", "ao", "sssr"],
    physicalSky: true,
    nativeBaseline: false,
    resetCamera: () => applyView(state.view),
    release,
    report
  });

  const diagFolder = panel.group("诊断", "GI 实时遥测");
  const telemetryNote = panel.note(diagFolder, "正在准备 GI 世界…");
  panel.onRefresh(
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
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!navigator.gpu || !context) throw new Error("当前浏览器不支持 WebGPU");

  const giEnabled = boolParam("gi", true);
  const vsmEnabled = boolParam("vsm", true);
  const aoEnabled = boolParam("ao", true);
  const ssrEnabled = boolParam("ssr", true);

  renderer = new Renderer({
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: vsmEnabled,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { ...AMBIENT_OCCLUSION_DEFAULT_SETTINGS, enabled: aoEnabled },
    screenSpaceReflections: { ...SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS, enabled: ssrEnabled },
    globalIllumination: globalIlluminationSettings({ enabled: giEnabled, profile: initialProfile }),
    autoExposure: initialAutoExposure,
    fixedExposure: initialFixedExposure,
    renderScale: 1
  });
  await loader.initialize(renderer, { context });
  renderer.device.addEventListener("uncapturederror", (event) => {
    gpuErrors.push(event.error.message);
    fail(event.error);
  });
  if (vsmEnabled) {
    renderer.setVsmSettings({ ...RANGE_CALIBRATION_VSM_SETTINGS, depthBiasTexels: 1.2 });
  }
  renderer.packed_visibility_sse_threshold = 0.1;
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  if (!initialAutoExposure) renderer.setFixedExposure(initialFixedExposure);

  applyLightingPreset(state.lightingPreset);
  resize();
  await loader.prepare(renderer, scene);
  applyView(initialView);

  if (enableDevTools) {
    disposeDevTools = await mountDemoDevTools(renderer);
  }
  buildPanel();

  ready = true;
  phaseEl.textContent = "Ready";
  lastTime = performance.now();
  rafId = requestAnimationFrame(loop);
}

Object.assign(window, {
  giLab: {
    report,
    setView: applyView,
    setCamera,
    setLightPreset: applyLightingPreset,
    setMotion: (mode: GiLabMotionMode) => {
      state.motionMode = mode;
      panel?.invalidate();
    },
    setDebugView: (view: RenderDebugViewName) => {
      if (renderer) renderer.render_debug_view = view;
      panel?.invalidate();
    },
    setLightingContribution: (mode: PhysicalLightingDiagnostic) => {
      state.lightingContribution = mode;
      applySun();
      panel?.invalidate();
    },
    setShutter: (open: number) => {
      state.dynamic.shutterAuto = false;
      state.dynamic.shutterOpen = open;
      updateDynamic(simSeconds, state.dynamic);
      panel?.invalidate();
    },
    setDynamics: (patch: {
      shutterAuto?: boolean;
      movingBox?: boolean;
      alcoveLightOrbit?: boolean;
      specularRibbonSweep?: boolean;
    }) => {
      if (patch.shutterAuto !== undefined) state.dynamic.shutterAuto = patch.shutterAuto;
      if (patch.movingBox !== undefined) state.dynamic.movingBox = patch.movingBox;
      if (patch.alcoveLightOrbit !== undefined) state.dynamic.alcoveLightOrbit = patch.alcoveLightOrbit;
      if (patch.specularRibbonSweep !== undefined) state.dynamic.specularRibbonSweep = patch.specularRibbonSweep;
      updateDynamic(simSeconds, state.dynamic);
      panel?.invalidate();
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
    state.motionMode = "off";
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
    if (event.code === "KeyH" && !event.repeat) panel?.toggleCollapsed();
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
window.addEventListener("pagehide", () => void release().catch(console.error), { once: true });

void start().catch(fail);
