import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel, framingFromBounds } from "../../shared/panel-runtime.ts";
import { Renderer, PerspectiveCamera, OrbitControls } from "../../../engine/src/index.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import { downloadJson, photograph, presetButtons } from "../../shared/showcase-ui.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { createSeaIslandScene } from "./scene.ts";
import { islandSurfaceHeight, ISLAND_REVISION, SEA_LEVEL } from "./island.mjs";
import { CAMERAS, ISLAND_PRESETS, type IslandPresetId, type CameraId } from "./presets.ts";
import "./style.css";

/** Reference clear-sky solar irradiance used by the Weather example. */
const SOLAR_IRRADIANCE = [1.474, 1.8504, 1.91198] as const;
/** Internal render resolution relative to the output; FSR3 reconstructs to full output. */
const RENDER_SCALE = 0.75;
/** Outdoor SSSR: low-rate, thicker hit tolerance than the kitchen preset. */
const REFLECTIONS = {
  reflectionResolution: "low-rate",
  maxRoughness: 0.6,
  roughnessFadeEnd: 0.55,
  strength: 1,
  thicknessMeters: 0.5,
  metersPerWorldUnit: 1,
  temporalStability: 0.7
} as const;
let reflections = true;

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "cooked",
  scene: () => world.scene
});
const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const loading = document.querySelector<HTMLElement>("#loading")!;
const phase = document.querySelector<HTMLElement>("#phase")!;
const world = createSeaIslandScene(),
  environment = world.scene.physical_environment;
const panel = new ExampleDebugPanel({
  title: "Sea Island",
  subtitle: "Procedural island / physical environment"
});
panel.setVisible(false);

const camera = new PerspectiveCamera({ aspect: innerWidth / innerHeight });
camera.near = 0.1;
camera.far = 60000;
camera.fovDegrees = 45;
const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.minDistance = 2;
orbit.maxDistance = 4000;
orbit.maxPolarAngle = Math.PI * 0.495;
orbit.stopListenToKeyEvents();

let renderer: Renderer | undefined, release: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
const abort = new AbortController();
let ready = false,
  failed = false,
  disposed = false,
  playing = false,
  last = 0,
  speed = 1,
  firstFrameMs: number | null = null,
  captureRequested = false;
let preset: IslandPresetId = "golden",
  viewpoint: CameraId = "meadow",
  keepCamera = false;
let azimuth = 200,
  elevation = 4,
  strength = 0.8,
  tint: [number, number, number] = [1, 1, 1];
const started = performance.now();
const loadingTimer = setInterval(() => {
  document.querySelector("#elapsed")!.textContent = `${((performance.now() - started) / 1000).toFixed(1)} s`;
}, 250);

/** Lowest allowed eye height at (x, z): above the island surface or the sea. */
function floorAt(x: number, z: number) {
  return Math.max(SEA_LEVEL, islandSurfaceHeight(x, z));
}

function setCamera(id: CameraId) {
  viewpoint = id;
  const c = CAMERAS[id];
  const lift = (x: number, y: number, z: number) => (c.ground ? floorAt(x, z) + y : Math.max(y, floorAt(x, z) + 1.2));
  const eye = [c.position[0], lift(c.position[0], c.position[1], c.position[2]), c.position[2]] as const;
  const target = [c.target[0], lift(c.target[0], c.target[1], c.target[2]), c.target[2]] as const;
  camera.position.set(eye[0], eye[1], eye[2]);
  orbit.target.set(target[0], target[1], target[2]);
  camera.lookAt({ x: target[0], y: target[1], z: target[2] });
  camera.update();
  orbit.reset();
  renderer?.invalidateTemporalHistory();
}

function sun() {
  const a = (azimuth * Math.PI) / 180,
    e = (elevation * Math.PI) / 180;
  environment.setSun(
    [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)],
    [
      SOLAR_IRRADIANCE[0] * strength * tint[0],
      SOLAR_IRRADIANCE[1] * strength * tint[1],
      SOLAR_IRRADIANCE[2] * strength * tint[2]
    ]
  );
}

const selectButtons = presetButtons(
  Object.fromEntries(Object.entries(ISLAND_PRESETS).map(([id, p]) => [id, p.title])) as Record<
    IslandPresetId,
    string
  >,
  setPreset
);

function setPreset(id: IslandPresetId) {
  const p = ISLAND_PRESETS[id];
  if (!p) throw new Error("Unknown island preset");
  preset = id;
  azimuth = p.azimuth;
  elevation = p.elevation;
  strength = p.strength;
  tint = [...p.tint];
  environment.setSource("physical");
  environment.setSolarEnabled(true);
  environment.setLightingDiagnostic("all", true);
  environment.setSkyLuminanceScale(p.sky);
  environment.weather.setField(null);
  environment.weather.configure({
    enabled: true,
    coverage: p.coverage,
    cloudType: p.cloudType,
    cirrusCoverage: p.cirrusCoverage,
    cloudBaseAltitude: p.cloudBaseAltitude,
    cloudThickness: p.cloudThickness,
    densityScale: p.densityScale,
    wind: p.wind,
    scattering: 1,
    absorption: 0.01
  });
  Object.assign(world.fog, p.fog);
  world.applyFog();
  sun();
  if (renderer) {
    renderer.setFixedExposure(p.exposure);
    renderer.bloom_enabled = p.bloom;
    renderer.shadowVisibilityEnabled = true;
    renderer.setScreenSpaceReflectionsSettings({ ...REFLECTIONS, enabled: reflections });
    renderer.fsr3_enabled = true;
    renderer.setResolutionScale(RENDER_SCALE);
  }
  if (!keepCamera) setCamera(p.camera);
  selectButtons(id, `${p.title} — ${p.subtitle}`, p.description);
  updatePlay();
  panel.invalidate();
}

function updatePlay() {
  const button = document.querySelector<HTMLButtonElement>("#play")!;
  button.textContent = playing ? "Pause" : "Play wind";
  button.setAttribute("aria-pressed", String(playing));
}

function report() {
  const snapshot = environment.snapshot();
  return {
    ready,
    failed,
    disposed,
    frame: renderer?.frame_count ?? 0,
    preset,
    viewpoint,
    playing,
    firstFrameMs,
    camera: [camera.position.x, camera.position.y, camera.position.z],
    stage: "step-3: offline terrain, cliffs, seabed, rocks, bamboo clumps and meadow tiles; placeholder sea",
    terrain: { revision: ISLAND_REVISION, offlineCook: true, initialization: release?.initialization },
    sun: { azimuth, elevation, strength, tint },
    environment: { ...snapshot, weather: snapshot.weather ? { ...snapshot.weather, field: null } : undefined },
    fog: { ...world.fog },
    resolution: renderer?.resolutionEvidence(),
    pipelines: renderer?.device ? renderer.pipelinePreparationEvidence() : null,
    deviceLost: renderer?.deviceLost ?? false
  };
}

const perf = createPerformanceCapture({
  getRenderer: () => renderer,
  isReady: () => ready,
  isDisposed: () => disposed,
  hasFailed: () => failed,
  report,
  isPlaying: () => playing,
  timeSeconds: () => environment.timeSeconds,
  cloudsEnabled: () => environment.weather.snapshot().enabled
});

// ---- Panel ----
const presets = panel.group("场景", "光照预设");
panel.bind(presets, {
  label: "预设",
  read: () => preset,
  write: setPreset,
  options: {
    options: Object.fromEntries(Object.entries(ISLAND_PRESETS).map(([key, value]) => [value.title, key]))
  }
});
panel.action(presets, "恢复当前预设", () => setPreset(preset));

const cameraFolder = panel.folder("Camera", false);
panel.bind(cameraFolder, {
  label: "观察机位",
  read: () => viewpoint,
  write: setCamera,
  options: { options: Object.fromEntries(Object.entries(CAMERAS).map(([id, c]) => [c.label, id])) }
});
panel.bind(cameraFolder, {
  label: "切预设保持相机",
  read: () => keepCamera,
  write: (v) => {
    keepCamera = v;
  }
});

const sunFolder = panel.folder("Sun", false);
for (const [label, read, write, min, max, step] of [
  ["方位角 °", () => azimuth, (v: number) => (azimuth = v), 0, 360, 1],
  ["高度角 °", () => elevation, (v: number) => (elevation = v), -6, 90, 0.1],
  ["强度", () => strength, (v: number) => (strength = v), 0, 2, 0.01]
] as const) {
  panel.bind(sunFolder, {
    label,
    read,
    write: (v: number) => {
      write(v);
      sun();
    },
    options: { min, max, step }
  });
}

const clouds = panel.folder("Volumetric Clouds", false);
panel.bind(clouds, {
  label: "启用云",
  read: () => environment.weather.snapshot().enabled,
  write: (enabled) => environment.weather.configure({ enabled })
});
panel.bind(clouds, {
  label: "覆盖率",
  read: () => environment.weather.snapshot().coverage,
  write: (coverage) => environment.weather.configure({ coverage }),
  options: { min: 0, max: 1, step: 0.01 }
});
panel.bind(clouds, {
  label: "播放倍率",
  read: () => speed,
  write: (v) => {
    speed = v;
  },
  options: { min: 0.1, max: 10, step: 0.1 }
});

const fogFolder = panel.folder("Height Fog", false);
panel.bind(fogFolder, {
  label: "启用",
  read: () => world.fog.enabled,
  write: (v) => {
    world.fog.enabled = v;
    world.applyFog();
  }
});
for (const [label, key, min, max, step] of [
  ["能见度 km", "visibilityKm", 2, 120, 1],
  ["高度衰减", "falloff", 0.0005, 0.03, 0.0005],
  ["相函数 g", "g", 0, 0.9, 0.01]
] as const)
  panel.bind(fogFolder, {
    label,
    read: () => world.fog[key],
    write: (v) => {
      world.fog[key] = v;
      world.applyFog();
    },
    options: { min, max, step }
  });
panel.note(
  fogFolder,
  "第 3 步：岛体、崖壁、海床、礁石、竹林与草地均为离线 cook 产物；海面仍是不透明占位平面。水面与月亮星空按 README 的阶段接入。"
);

const waterFolder = panel.folder("Water", false);
panel.bind(waterFolder, {
  label: "水面不透明度",
  read: () => world.water.diffuse_color.a,
  write: (v) => {
    world.water.diffuse_color.a = v;
  },
  options: { min: 0.05, max: 1, step: 0.01 }
});
panel.bind(waterFolder, {
  label: "水面粗糙度",
  read: () => world.water.roughness_factor,
  write: (v) => {
    world.water.roughness_factor = v;
  },
  options: { min: 0, max: 0.5, step: 0.01 }
});
panel.bind(waterFolder, {
  label: "SSSR",
  read: () => reflections,
  write: (v) => {
    reflections = v;
    renderer?.setScreenSpaceReflectionsSettings({ ...REFLECTIONS, enabled: v });
  }
});

const diagnostics = panel.folder("GPU Capture & Export", false),
  evidence = document.createElement("pre");
panel.content(diagnostics, evidence);
panel.onRefresh(
  () => {
    evidence.textContent = JSON.stringify({ scene: report(), performance: perf.summary() }, null, 2);
  },
  { folder: diagnostics, intervalMs: 1500 }
);
for (const mode of ["full", "work", "span", "off"] as const)
  panel.action(
    diagnostics,
    `采样 60 帧 / ${mode}`,
    async () => {
      await perf.capture(60, mode);
    },
    () => perf.busy
  );
panel.action(
  diagnostics,
  "导出逐帧 JSON",
  () => downloadJson(perf.result, "sea-island-performance.json"),
  () => !perf.result || perf.busy
);

// ---- Runtime ----
function resize() {
  renderer?.resize(Math.max(320, innerWidth), Math.max(240, innerHeight));
  camera.aspect = innerWidth / innerHeight;
  camera.update();
  orbit.updateViewportSize();
}

function fail(error: unknown) {
  loader.fail(error);
  clearInterval(loadingTimer);
  failed = true;
  ready = false;
  loading.classList.remove("complete");
  phase.textContent = `失败：${error instanceof Error ? error.message : String(error)}`;
  panel.showError(error);
  console.error(error);
}

let metricAt = started,
  metricFrame = 0;
function frame(now: number) {
  if (disposed) return;
  requestAnimationFrame(frame);
  const delta = last ? Math.min(0.1, (now - last) / 1000) : 0;
  last = now;
  if (!ready || !renderer || document.hidden) return;
  try {
    orbit.update(delta);
    const floor = floorAt(camera.position.x, camera.position.z) + 1.2;
    if (camera.position.y < floor) {
      camera.position.y = floor;
      camera.update();
    }
    if (playing) environment.setTimeSeconds(environment.timeSeconds + delta * speed);
    const before = renderer.frame_count,
      at = performance.now();
    if (allowPanelFrame(renderer)) renderer.render(world.scene, camera, delta);
    perf.record(now, at, performance.now() - at, before, renderer.frame_count);
    if (renderer.frame_count > 0 && firstFrameMs === null) {
      firstFrameMs = performance.now() - started;
      clearInterval(loadingTimer);
      loading.classList.add("complete");
    }
    if (captureRequested && renderer.frame_count > before) {
      captureRequested = false;
      photograph(canvas, `sea-island-${preset}.png`);
    }
    if (now - metricAt > 1200) {
      document.querySelector("#stats")!.textContent =
        `${(((renderer.frame_count - metricFrame) * 1000) / (now - metricAt)).toFixed(1)} submitted fps · ${RENDER_SCALE}× + FSR3`;
      metricFrame = renderer.frame_count;
      metricAt = now;
    }
  } catch (error) {
    fail(error);
  }
}

async function start() {
  if (!navigator.gpu) throw new Error("需要 WebGPU 浏览器");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas unavailable");
  setPreset("golden");
  renderer = new Renderer({
    enableVsm: true,
    autoExposure: false,
    fixedExposure: ISLAND_PRESETS.golden.exposure,
    renderScale: RENDER_SCALE,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { ...REFLECTIONS, enabled: reflections },
    globalIllumination: { enabled: false },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  renderer.packed_visibility_sse_threshold = 0.5;
  await loader.initialize(renderer, { context });
  renderer.device.addEventListener("uncapturederror", (e) => fail(e.error));
  setPreset(preset);
  resize();
  release = await loadCookedScene(
    renderer,
    world.scene,
    new URL("./assets/cooked/", location.href).href,
    abort.signal,
    (value) => {
      phase.textContent = value;
    }
  );
  if (disposed) {
    await release.dispose();
    return;
  }
  phase.textContent = "Preparing physical sky & first frame…";
  await loader.prepare(renderer, world.scene);
  if (disposed) return;
  panel.onDispose(await mountDemoDevTools(renderer));
  ready = true;
  metricAt = performance.now();
  metricFrame = renderer.frame_count;
  mountLibraryPanel({
    id: "sea-island",
    panel,
    renderer: () => renderer,
    scene: () => world.scene,
    camera,
    controls: () => orbit,
    canvas,
    modules: ["vsm", "sssr"],
    physicalSky: true,
    resetCamera: () => setCamera(viewpoint),
    release: dispose,
    report,
    sky: {
      azimuth: () => azimuth,
      elevation: () => elevation,
      direction: (a, e) => {
        azimuth = a;
        elevation = e;
        sun();
      }
    },
    framing: () => release?.framing ?? framingFromBounds([...world.scene.instances.bounding_box])
  });
  panel.setEnabled(true);
  requestAnimationFrame(frame);
}

document.querySelector<HTMLButtonElement>("#play")!.onclick = () => {
  playing = !playing;
  updatePlay();
};
document.querySelector<HTMLButtonElement>("#settings")!.onclick = (e) => {
  panel.setVisible(panel.element.hidden);
  (e.currentTarget as HTMLElement).setAttribute("aria-expanded", String(!panel.element.hidden));
};
document.querySelector<HTMLButtonElement>("#hide-ui")!.onclick = () => document.body.classList.toggle("clean");
document.querySelector<HTMLButtonElement>("#photograph")!.onclick = () => {
  captureRequested = true;
};
window.addEventListener("keydown", (e) => {
  if (e.key.toLowerCase() === "h" && !["INPUT", "SELECT", "TEXTAREA"].includes((e.target as HTMLElement).tagName))
    document.body.classList.toggle("clean");
});
window.addEventListener("resize", resize);

async function dispose() {
  loader.cancel();
  if (disposed) return;
  disposed = true;
  abort.abort();
  clearInterval(loadingTimer);
  ready = false;
  orbit.dispose();
  panel.dispose();
  try {
    if (renderer && !renderer.deviceLost) {
      if (release) await release.dispose();
      else await renderer.releaseScene(world.scene);
    }
  } finally {
    world.scene.dispose();
    renderer?.destroy();
  }
}
window.addEventListener("pagehide", () => void dispose(), { once: true });

Object.assign(window, {
  seaIslandDemo: {
    report,
    setPreset,
    setCamera,
    setPlaying: (v: boolean) => {
      playing = v;
      updatePlay();
    },
    setSun: (v: { azimuth: number; elevation: number; strength?: number }) => {
      azimuth = v.azimuth;
      elevation = v.elevation;
      strength = v.strength ?? strength;
      sun();
    },
    capturePerformance: perf.capture,
    diagnosticFrames: perf.frames,
    dispose,
    /** Performance ablation only; restores with setPreset(). */
    setDiagnostics: (v: { waterTransparent?: boolean; sssr?: boolean; clouds?: boolean; vsm?: boolean }) => {
      if (v.waterTransparent !== undefined) world.setWaterTransparent(v.waterTransparent);
      if (v.sssr !== undefined) {
        reflections = v.sssr;
        renderer?.setScreenSpaceReflectionsSettings({ ...REFLECTIONS, enabled: v.sssr });
      }
      if (v.clouds !== undefined) environment.weather.configure({ enabled: v.clouds });
      if (v.vsm !== undefined && renderer) renderer.shadowVisibilityEnabled = v.vsm;
      renderer?.invalidateTemporalHistory();
    },
    hideUI: (v: boolean) => document.body.classList.toggle("clean", v)
  }
});
void start().catch(fail);
