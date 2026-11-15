import {
  Renderer,
  PerspectiveCamera,
  OrbitControls,
  RENDER_DEBUG_VIEW_OPTIONS,
  type RenderDebugViewName,
  type CloudLayerInput
} from "../../../engine/src/index.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import { downloadJson, photograph, presetButtons } from "../../shared/showcase-ui.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { createWeatherScene } from "./scene.ts";
import { CAMERAS, WEATHER_PRESETS, cloudBreakField, type WeatherPresetId, type CameraId } from "./presets.ts";
import { TERRAIN_REVISION } from "./terrain.mjs";
import "./style.css";

const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const phase = document.querySelector<HTMLElement>("#phase")!;
const loading = document.querySelector<HTMLElement>("#loading")!;
const panel = new ExampleDebugPanel({
  title: "Atmospheric Valley",
  subtitle: "Physical environment / advanced controls"
});
panel.setVisible(false);
const world = createWeatherScene(),
  environment = world.scene.physical_environment;
const camera = new PerspectiveCamera({ aspect: innerWidth / innerHeight });
camera.near = 1;
camera.far = 90000;
camera.fovDegrees = 45;
const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.minDistance = 60;
orbit.maxDistance = 34000;
orbit.maxPolarAngle = Math.PI * 0.49;
orbit.stopListenToKeyEvents();
let renderer: Renderer | undefined, release: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let ready = false,
  failed = false,
  disposed = false,
  playing = false,
  last = 0,
  firstFrameMs: number | null = null;
let preset: WeatherPresetId = "golden",
  viewpoint: CameraId = "panorama",
  keepCamera = false;
let azimuth = 210,
  elevation = 11,
  strength = 0.85,
  speed = 1;
let diagnosticTimeStep: number | null = null,
  diagnosticTimeFrame = -1;
const started = performance.now(),
  abort = new AbortController();
let captureRequested = false;
const loadingTimer = setInterval(() => {
  document.querySelector("#elapsed")!.textContent = `${((performance.now() - started) / 1000).toFixed(1)} s`;
}, 250);
function setCamera(id: CameraId) {
  viewpoint = id;
  const c = CAMERAS[id];
  camera.position.set(
    c.position[0],
    Math.max(c.position[1], world.terrainHeight(c.position[0], c.position[2]) + 80),
    c.position[2]
  );
  orbit.target.set(c.target[0], c.target[1], c.target[2]);
  camera.lookAt({ x: c.target[0], y: c.target[1], z: c.target[2] });
  camera.update();
  orbit.reset();
  renderer?.invalidateTemporalHistory();
}
function sun() {
  const a = (azimuth * Math.PI) / 180,
    e = (elevation * Math.PI) / 180;
  environment.setSun(
    [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)],
    [1.474 * strength, 1.8504 * strength, 1.91198 * strength]
  );
}
const selectButtons = presetButtons(
  Object.fromEntries(Object.entries(WEATHER_PRESETS).map(([id, p]) => [id, p.title])) as Record<
    WeatherPresetId,
    string
  >,
  setPreset
);
function setPreset(id: WeatherPresetId) {
  const p = WEATHER_PRESETS[id];
  if (!p) throw new Error("Unknown weather preset");
  preset = id;
  azimuth = p.azimuth;
  elevation = p.elevation;
  strength = p.strength;
  playing = p.playing;
  speed = 1;
  environment.setSource("physical");
  environment.setSolarEnabled(true);
  environment.setLightingDiagnostic("all", true);
  environment.setSkyLuminanceScale(p.sky);
  environment.setTimeSeconds(0);
  diagnosticTimeFrame = -1;
  environment.weather.setField(id === "shafts" ? cloudBreakField() : null);
  environment.weather.configure({
    enabled: true,
    coverage: p.coverage,
    wind: p.wind,
    layers: p.layers,
    scattering: 1,
    absorption: 0,
    prefixBudgetBytes: 16 * 1024 ** 2
  });
  Object.assign(world.fog, p.fog, {
    shadows: true,
    solar: true,
    localLights: false,
    scattering: [0.88, 0.93, 0.98],
    extinction: [1, 1, 1]
  });
  world.applyFog();
  sun();
  if (renderer) {
    renderer.setFixedExposure(p.exposure);
    renderer.bloom_enabled = false;
    renderer.shadowVisibilityEnabled = true;
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    renderer.fsr3_enabled = true;
    renderer.setResolutionScale(1);
  }
  if (!keepCamera) setCamera(p.camera);
  selectButtons(
    id,
    `${p.title} — ${p.subtitle}`,
    id === "shafts"
      ? "太阳 + Cloud Solar + VSM + 参与介质；Bloom 关闭。"
      : id === "fog"
        ? "低层水汽与局部谷雾；大气空气透视仍独立生效。"
        : "Physical atmosphere · Cloud solar transport · Native resolution"
  );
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
  const weather = snapshot.weather;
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
    terrain: {
      revision: TERRAIN_REVISION,
      offlineCook: true,
      sourceTriangles: 401408,
      initialization: release?.initialization
    },
    environment: {
      ...snapshot,
      weather: weather
        ? {
            ...weather,
            field: weather.field
              ? {
                  width: weather.field.width,
                  height: weather.field.height,
                  bytes: weather.field.rgba.byteLength
                }
              : null
          }
        : undefined
    },
    fog: { ...world.fog, volumeCount: world.scene.volumetrics.volumes.length },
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
  timeStep: () => diagnosticTimeStep,
  timeSeconds: () => environment.timeSeconds,
  cloudsEnabled: () => environment.weather.snapshot().enabled
});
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
panel.action(cameraFolder, "恢复当前预设", () => setPreset(preset));
const atmosphere = panel.folder("Atmosphere & Sun", false);
for (const [label, read, write, min, max, step] of [
  [
    "太阳方位 °",
    () => azimuth,
    (v: number) => {
      azimuth = v;
      sun();
    },
    0,
    360,
    1
  ],
  [
    "太阳高度 °",
    () => elevation,
    (v: number) => {
      elevation = v;
      sun();
    },
    0,
    80,
    0.5
  ],
  [
    "太阳辐照倍率",
    () => strength,
    (v: number) => {
      strength = v;
      sun();
    },
    0,
    3,
    0.05
  ],
  [
    "天空亮度",
    () => environment.skyLuminanceScale,
    (v: number) => environment.setSkyLuminanceScale(v),
    0,
    3,
    0.05
  ]
] as const)
  panel.bind(atmosphere, { label, read, write, options: { min, max, step } });
panel.bind(atmosphere, {
  label: "空气透视",
  read: () => environment.aerialPerspectiveEnabled,
  write: (v) => environment.setLightingDiagnostic("all", v)
});
panel.bind(atmosphere, {
  label: "物理太阳",
  read: () => environment.solarEnabled,
  write: (v) => environment.setSolarEnabled(v)
});
panel.note(atmosphere, "太阳圆盘随物理天空输出；当前没有独立圆盘开关。大气 LUT 使用既有 Earth profile。");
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
for (const i of [0, 1] as const)
  panel.bind(clouds, {
    label: `风速 ${i ? "Z" : "X"} m/s`,
    read: () => environment.weather.snapshot().wind[i],
    write: (v) => {
      const wind = [...environment.weather.snapshot().wind] as [number, number];
      wind[i] = v;
      environment.weather.configure({ wind });
    },
    options: { min: -100, max: 100, step: 1 }
  });
panel.bind(clouds, {
  label: "天气时间 s",
  read: () => environment.timeSeconds,
  write: (v) => environment.setTimeSeconds(v),
  options: { min: 0, max: 3600, step: 1 }
});
panel.bind(clouds, {
  label: "播放倍率",
  read: () => speed,
  write: (v) => {
    speed = v;
  },
  options: { min: 0.1, max: 10, step: 0.1 }
});
for (let i = 0; i < 3; i++) {
  const f = panel.folder(["低层积云", "中层云", "高层薄云"][i]!, false, clouds);
  const patch = (input: Partial<CloudLayerInput>) =>
    environment.weather.configure({
      layers: environment.weather.snapshot().layers.map((l, n) => (n === i ? { ...l, ...input } : l))
    });
  for (const [label, key, min, max, step] of [
    ["高度 m", "altitude", 1000, 18000, 100],
    ["厚度 m", "thickness", 100, 5000, 100],
    ["密度", "density", 0, 0.1, 0.001],
    ["Shape", "shape", 0, 1, 0.05],
    ["Detail", "detail", 0, 1, 0.05],
    ["Weather contrast", "weatherExponent", 0.1, 4, 0.1],
    ["Height bias", "heightBias", 0.05, 1, 0.05],
    ["Filter width", "filterWidth", 0.05, 1, 0.05]
  ] as const) {
    panel.bind(f, {
      label,
      read: () => environment.weather.snapshot().layers[i]![key],
      write: (v) => patch({ [key]: v }),
      options: { min, max, step }
    });
  }
}
for (const key of ["scattering", "absorption"] as const)
  panel.bind(clouds, {
    label: key,
    read: () => environment.weather.snapshot()[key],
    write: (v) => environment.weather.configure({ [key]: v }),
    options: { min: 0, max: 2, step: 0.01 }
  });
panel.note(
  clouds,
  "Cloud Solar / BSM、自阴影、Weather Field、动态 IBL 与 Temporal 随云路径生效；当前没有公开的独立关闭开关。"
);
const fog = panel.folder("Fog & Participating Media", false);
for (const [label, key] of [
  ["Height fog", "enabled"],
  ["局部山谷雾", "local"],
  ["太阳体积散射", "solar"],
  ["消费 VSM 几何遮挡", "shadows"],
  ["近景点灯 / 无灯影", "localLights"]
] as const)
  panel.bind(fog, {
    label,
    read: () => world.fog[key],
    write: (v) => {
      world.fog[key] = v;
      world.applyFog();
    }
  });
for (const [label, key, min, max, step] of [
  ["能见度 km", "visibilityKm", 5, 100, 1],
  ["雾基准高度 m", "baseHeight", 0, 2000, 10],
  ["高度衰减 /m", "falloff", 0, 0.02, 0.0001],
  ["相函数 g", "g", 0, 0.8, 0.01],
  ["局部雾密度", "localDensity", 0, 2, 0.01]
] as const)
  panel.bind(fog, {
    label,
    read: () => world.fog[key],
    write: (v) => {
      world.fog[key] = v;
      world.applyFog();
    },
    options: { min, max, step }
  });
for (const kind of ["scattering", "extinction"] as const) {
  const f = panel.folder(`${kind} RGB / extinction scale`, false, fog);
  for (let i = 0; i < 3; i++)
    panel.bind(f, {
      label: ["R", "G", "B"][i]!,
      read: () => world.fog[kind][i]!,
      write: (v) => {
        if (kind === "extinction" && v < world.fog.scattering[i]!)
          throw new RangeError("Extinction must be >= scattering in this channel");
        if (kind === "scattering" && v > world.fog.extinction[i]!)
          throw new RangeError("Scattering must be <= extinction in this channel");
        world.fog[kind][i] = v;
        world.applyFog();
      },
      options: { min: 0, max: 1, step: 0.01 }
    });
}
panel.note(
  fog,
  "光柱来自太阳方向、Cloud Solar、VSM 和 Fog 的联合积分，无锥体或径向模糊。局部灯仅近景诊断，不投影。"
);
const lighting = panel.folder("Lighting Integration", false);
panel.bind(lighting, {
  label: "VSM 实体太阳阴影",
  read: () => renderer?.shadowVisibilityEnabled ?? true,
  write: (v) => {
    if (renderer) renderer.shadowVisibilityEnabled = v;
  }
});
panel.bind(lighting, {
  label: "SSSR（实体反射路径）",
  read: () => renderer?.screenSpaceReflectionsSettings.enabled ?? false,
  write: (enabled) => renderer?.setScreenSpaceReflectionsSettings({ enabled })
});
panel.note(
  lighting,
  "地形为粗糙非金属，默认不运行 SSSR。此示例没有透明展品；透明与环境的消费见独立 Lab / 联合回归夹具。Surfel GI 始终关闭。"
);
const display = panel.folder("Display", false);
panel.bind(display, {
  label: "Bloom（全局后处理）",
  read: () => renderer?.bloom_enabled ?? false,
  write: (v) => {
    if (renderer) renderer.bloom_enabled = v;
  }
});
panel.bind(display, {
  label: "固定曝光",
  read: () => renderer?.fixedExposure ?? 12,
  write: (v) => renderer?.setFixedExposure(v),
  options: { min: 0.5, max: 32, step: 0.25 }
});
panel.bind(display, {
  label: "FSR3 / Temporal",
  read: () => renderer?.fsr3_enabled ?? true,
  write: (v) => {
    if (renderer) renderer.fsr3_enabled = v;
  }
});
panel.note(
  display,
  "默认 renderScale = 1；云自身的既有四相重建分辨率不变。Tone mapping 沿用引擎，无独立曲线控制。"
);
const geometry = panel.folder("Geometry", false);
panel.bind(geometry, {
  label: "LOD SSE px",
  read: () => renderer?.packed_visibility_sse_threshold ?? 0.5,
  write: (v) => {
    if (renderer) renderer.packed_visibility_sse_threshold = v;
  },
  options: { min: 0.1, max: 8, step: 0.1 }
});
panel.bind(geometry, {
  label: "Debug view",
  read: () => renderer?.render_debug_view ?? "none",
  write: (v) => {
    if (renderer) renderer.render_debug_view = v as RenderDebugViewName;
  },
  options: {
    options: Object.fromEntries(
      RENDER_DEBUG_VIEW_OPTIONS.filter((v) =>
        ["none", "meshlet-id", "lod-cluster-level", "base-color", "shading-normal"].includes(v.view)
      ).map((v) => [v.label, v.view])
    )
  }
});
const diagnostics = panel.folder("Diagnostics", false),
  evidence = document.createElement("pre");
panel.content(diagnostics, evidence);
panel.onRefresh(
  () => {
    evidence.textContent = JSON.stringify({ scene: report(), performance: perf.summary() }, null, 2);
  },
  { folder: diagnostics, intervalMs: 2000 }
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
  "导出采样 JSON",
  () => downloadJson(perf.result, "weather-performance.json"),
  () => !perf.result || perf.busy
);
function resize() {
  renderer?.resize(Math.max(320, innerWidth), Math.max(240, innerHeight));
  camera.aspect = innerWidth / innerHeight;
  camera.update();
  orbit.updateViewportSize();
}
function fail(error: unknown) {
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
    // Keep orbit exploration above the authored height field, including outside bounds.
    camera.position.y = Math.max(
      camera.position.y,
      world.terrainHeight(camera.position.x, camera.position.z) + 35
    );
    camera.update();
    if (playing) {
      if (diagnosticTimeStep === null) environment.setTimeSeconds(environment.timeSeconds + delta * speed);
      else if (diagnosticTimeFrame !== renderer.frame_count) {
        diagnosticTimeFrame = renderer.frame_count;
        environment.setTimeSeconds(environment.timeSeconds + diagnosticTimeStep);
      }
    }
    const before = renderer.frame_count,
      at = performance.now();
    renderer.render(world.scene, camera, delta);
    perf.record(now, at, performance.now() - at, before, renderer.frame_count);
    if (renderer.frame_count > 0 && firstFrameMs === null) {
      firstFrameMs = performance.now() - started;
      clearInterval(loadingTimer);
      loading.classList.add("complete");
    }
    if (captureRequested && renderer.frame_count > before) {
      captureRequested = false;
      photograph(canvas, `weather-${preset}.png`);
    }
    if (now - metricAt > 1200) {
      document.querySelector("#stats")!.textContent =
        `${(((renderer.frame_count - metricFrame) * 1000) / (now - metricAt)).toFixed(1)} submitted fps · 1.0×`;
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
    fixedExposure: WEATHER_PRESETS.golden.exposure,
    renderScale: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    surfelGi: { enabled: false },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  renderer.bloom_enabled = false;
  renderer.packed_visibility_sse_threshold = 0.5;
  await renderer.initialize({ context });
  renderer.device.addEventListener("uncapturederror", (e) => fail(e.error));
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
  panel.onDispose(await mountDemoDevTools(renderer));
  ready = true;
  metricAt = performance.now();
  metricFrame = renderer.frame_count;
  panel.setEnabled(true);
  phase.textContent = "Preparing physical sky & first frame…";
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
document.querySelector<HTMLButtonElement>("#hide-ui")!.onclick = () =>
  document.body.classList.toggle("clean");
document.querySelector<HTMLButtonElement>("#photograph")!.onclick = () => {
  captureRequested = true;
};
window.addEventListener("keydown", (e) => {
  if (
    e.key.toLowerCase() === "h" &&
    !["INPUT", "SELECT", "TEXTAREA"].includes((e.target as HTMLElement).tagName)
  )
    document.body.classList.toggle("clean");
});
window.addEventListener("resize", resize);
async function dispose() {
  if (disposed) return;
  disposed = true;
  clearInterval(loadingTimer);
  ready = false;
  abort.abort();
  orbit.dispose();
  panel.dispose();
  try {
    await release?.dispose();
  } finally {
    world.scene.dispose();
    renderer?.destroy();
  }
}
window.addEventListener(
  "pagehide",
  () => {
    void dispose();
  },
  { once: true }
);
Object.assign(window, {
  weatherDemo: {
    report,
    setPreset,
    setCamera,
    setPlaying: (v: boolean) => {
      playing = v;
      updatePlay();
    },
    setWeather: (v: Parameters<typeof environment.weather.configure>[0]) => environment.weather.configure(v),
    setField: (v: Parameters<typeof environment.weather.setField>[0]) => environment.weather.setField(v),
    setFog: (v: Partial<typeof world.fog>) => {
      Object.assign(world.fog, v);
      world.applyFog();
    },
    setSun: (v: { azimuth: number; elevation: number; strength?: number }) => {
      azimuth = v.azimuth;
      elevation = v.elevation;
      strength = v.strength ?? strength;
      sun();
    },
    setDiagnosticCamera: (position: [number, number, number], target: [number, number, number]) => {
      if (![...position, ...target].every(Number.isFinite)) throw new RangeError("Invalid camera");
      camera.position.set(...position);
      orbit.target.set(...target);
      camera.lookAt({ x: target[0], y: target[1], z: target[2] });
      camera.update();
      orbit.reset();
      renderer?.invalidateTemporalHistory();
    },
    setDiagnosticTime: (v: number) => environment.setTimeSeconds(v),
    setDiagnosticTimeStep: (v: number | null) => {
      if (v !== null && (!Number.isFinite(v) || v <= 0 || v > 0.1))
        throw new RangeError("Step must be null or 0..0.1 seconds");
      diagnosticTimeStep = v;
      diagnosticTimeFrame = -1;
    },
    capturePerformance: perf.capture,
    diagnosticFrames: perf.frames,
    dispose,
    hideUI: (v: boolean) => document.body.classList.toggle("clean", v)
  }
});
void start().catch(fail);
