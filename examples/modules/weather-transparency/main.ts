import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  RENDER_DEBUG_VIEW_OPTIONS,
  type RenderDebugViewName,
  type CloudLayerInput
} from "../../../engine/src/index.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import {
  readDevToolsFrames,
  prepareRendererProfile,
  gpuFrameIntervals
} from "../../../engine/src/devtools.ts";
import type { AtmosphereLook, FogTint } from "./media.ts";
import "./weather.css";
import { GALLERY_CAMERA, createWeatherScene } from "./scene.ts";

const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const phase = document.querySelector<HTMLElement>("#phase")!;
const elapsed = document.querySelector<HTMLElement>("#elapsed")!;
const panel = new ExampleDebugPanel({ title: "Weather Valley", subtitle: "光 · 云 · 雾 / M1–M4" });
const world = createWeatherScene();
const environment = world.scene.physical_environment;
const initialLayers = environment.weather.snapshot().layers;
const camera = new PerspectiveCamera({ aspect: window.innerWidth / window.innerHeight });
camera.near = 0.5;
camera.far = 80000;
camera.fovDegrees = 58;
const orbit = new OrbitControls(camera, canvas);
orbit.target.set(0, 25, 0);
orbit.enableDamping = true;
orbit.minDistance = 5;
orbit.maxDistance = 35000;
orbit.maxPolarAngle = Math.PI * 0.495;
orbit.stopListenToKeyEvents();
let renderer: Renderer | undefined;
let ready = false,
  disposed = false,
  last = 0;
let playing = false,
  moving = false,
  speed = 1;
let motionTime = 0;
// Explicit diagnostic trajectory: weather advances once per submitted frame, independent of RAF/FPS.
let diagnosticTimeStep: number | null = null;
let diagnosticTimeFrame = -1;
let density = 1,
  azimuth = 220,
  elevation = 20,
  sunScale = 0.7;
let failed = false;
const started = performance.now();

function fail(error: unknown): void {
  failed = true;
  ready = false;
  const message = error instanceof Error ? error.message : String(error);
  phase.textContent = `失败：${message}`;
  panel.showError(error);
  console.error(error);
}

function resetCamera(): void {
  const preset = GALLERY_CAMERA;
  camera.position.set(...preset.position);
  orbit.target.set(...preset.target);
  camera.lookAt({ x: preset.target[0], y: preset.target[1], z: preset.target[2] });
  camera.update();
  orbit.reset();
  renderer?.invalidateTemporalHistory();
}

function sun(): void {
  const a = (azimuth * Math.PI) / 180,
    e = (elevation * Math.PI) / 180;
  environment.setSun(
    [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)],
    [1.474 * sunScale, 1.8504 * sunScale, 1.91198 * sunScale]
  );
}

let selectedLook: AtmosphereLook = "morning";
function setLook(look: AtmosphereLook): void {
  selectedLook = look;
  world.media.setLook(look);
  azimuth = 220;
  elevation = 20;
  sunScale = 0.7;
  environment.weather.configure({ enabled: true, coverage: look === "shafts" ? 0.18 : 0.32 });
  sun();
  document.querySelectorAll<HTMLButtonElement>("[data-look]").forEach((button) => {
    const active = button.dataset.look === look;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  panel.invalidate();
}
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-look]")) {
  button.addEventListener("click", () => setLook(button.dataset.look as AtmosphereLook));
}
const media = world.media.settings;
const lookFolder = panel.folder("氛围 / M4", true);
panel.bind(lookFolder, {
  label: "光照氛围",
  read: () => selectedLook,
  write: (v) => setLook(v),
  options: { options: { 晨光薄雾: "morning", 通透材质: "clear", 太阳光柱: "shafts" } }
});
const mediaNote = document.createElement("p");
mediaNote.className = "media-note";
mediaNote.textContent =
  "太阳穿过云隙与山谷薄雾形成体积光柱；转向太阳可观察前向散射光晕。局部灯单独按需开启。";
panel.content(lookFolder, mediaNote);
panel.bind(lookFolder, {
  label: "高度雾",
  read: () => media.heightEnabled,
  write: (v) => {
    media.heightEnabled = v;
    world.media.apply();
  }
});
for (const [label, key, min, max, step] of [
  ["基准能见度 (km)", "visibilityKm", 2, 80, 1],
  ["雾基准高度 (m)", "baseHeight", -50, 150, 5],
  ["高度衰减 /m", "falloff", 0, 0.03, 0.001],
  ["前向散射 g", "anisotropy", -0.5, 0.8, 0.05],
  ["雾域半径 (m)", "maxDistance", 1000, 12000, 500]
] as const) {
  panel.bind(lookFolder, {
    label,
    read: () => media[key],
    write: (v) => {
      media[key] = v;
      world.media.apply();
    },
    options: { min, max, step }
  });
}
const localFog = panel.folder("局部介质 / 灯束", false, lookFolder);
panel.bind(localFog, {
  label: "台后局部雾",
  read: () => media.localEnabled,
  write: (v) => {
    media.localEnabled = v;
    world.media.apply();
  }
});
panel.bind(localFog, {
  label: "雾色",
  read: () => media.tint,
  write: (v) => {
    media.tint = v as FogTint;
    world.media.apply();
  },
  options: { options: { 珍珠灰: "pearl", 冰蓝: "blue", 琥珀: "amber" } }
});
for (const [label, key, min, max, step] of [
  ["局部密度", "localDensity", 0, 4, 0.05],
  ["局部雾高度 (m)", "localHeight", 0, 160, 2],
  ["局部雾前后 (m)", "localZ", -400, 60, 10],
  ["灯光强度倍率", "lampPower", 0, 5, 0.1]
] as const) {
  panel.bind(localFog, {
    label,
    read: () => media[key],
    write: (v) => {
      media[key] = v;
      world.media.apply();
    },
    options: { min, max, step }
  });
}
panel.bind(localFog, {
  label: "局部灯体积散射",
  read: () => media.localLights,
  write: (v) => {
    media.localLights = v;
    world.media.apply();
  }
});
panel.bind(localFog, {
  label: "雾内太阳几何阴影",
  read: () => media.shadows,
  write: (v) => {
    media.shadows = v;
    world.media.apply();
  }
});
const lightNote = document.createElement("p");
lightNote.className = "media-note";
lightNote.textContent =
  "琥珀 Spot + 冰蓝 Point；局部灯不含阴影。关闭局部雾、局部灯与雾阴影可单独观察纯高度雾。";
panel.content(localFog, lightNote);

const sceneFolder = panel.folder("场景", false);
panel.bind(sceneFolder, {
  label: "透明物体运动",
  read: () => moving,
  write: (v) => {
    moving = v;
    world.updateMotion(motionTime, moving);
  }
});

const weatherFolder = panel.folder("天气 / 云层", false);
panel.bind(weatherFolder, {
  label: "启用云",
  read: () => environment.weather.snapshot().enabled,
  write: (enabled) => environment.weather.configure({ enabled })
});
panel.bind(weatherFolder, {
  label: "覆盖率",
  read: () => environment.weather.snapshot().coverage,
  write: (coverage) => environment.weather.configure({ coverage }),
  options: { min: 0, max: 1, step: 0.01 }
});
panel.bind(weatherFolder, {
  label: "整体密度倍率",
  read: () => density,
  write: (value) => {
    environment.weather.configure({
      layers: environment.weather
        .snapshot()
        .layers.map((l, i) => ({ ...l, density: initialLayers[i]!.density * value }))
    });
    density = value;
  },
  options: { min: 0.05, max: 6, step: 0.05 }
});
panel.bind(weatherFolder, {
  label: "风速 X (m/s)",
  read: () => environment.weather.snapshot().wind[0],
  write: (x) => environment.weather.configure({ wind: [x, environment.weather.snapshot().wind[1]] }),
  options: { min: -100, max: 100, step: 1 }
});
panel.bind(weatherFolder, {
  label: "风速 Z (m/s)",
  read: () => environment.weather.snapshot().wind[1],
  write: (z) => environment.weather.configure({ wind: [environment.weather.snapshot().wind[0], z] }),
  options: { min: -100, max: 100, step: 1 }
});
panel.bind(weatherFolder, {
  label: "播放天气时钟",
  read: () => playing,
  write: (v) => {
    playing = v;
  }
});
panel.bind(weatherFolder, {
  label: "时间速度",
  read: () => speed,
  write: (v) => {
    speed = v;
  },
  options: { min: 0.1, max: 20, step: 0.1 }
});
panel.bind(weatherFolder, {
  label: "绝对时间 (s)",
  read: () => environment.timeSeconds,
  write: (v) => environment.setTimeSeconds(v),
  options: { min: 0, max: 3600, step: 0.1 }
});
panel.action(weatherFolder, "晴空", () => environment.weather.configure({ coverage: 0 }));
panel.action(weatherFolder, "疏云", () => environment.weather.configure({ enabled: true, coverage: 0.45 }));
panel.action(weatherFolder, "阴天", () => environment.weather.configure({ enabled: true, coverage: 0.9 }));

// Each setter patches only the selected layer; editing cloud height never
// resets coverage, wind or a density change in another layer.
function patchLayer(index: number, patch: Partial<CloudLayerInput>): void {
  environment.weather.configure({
    layers: environment.weather
      .snapshot()
      .layers.map((layer, i) => (i === index ? { ...layer, ...patch } : layer))
  });
}
for (let index = 0; index < 3; index++) {
  const layerFolder = panel.folder(["低层积云", "中层云", "高层薄云"][index]!, false, weatherFolder);
  for (const [label, key, min, max, step] of [
    ["云底 (m)", "altitude", 500, 16000, 100],
    ["厚度 (m)", "thickness", 100, 5000, 50],
    ["密度", "density", 0, 0.15, 0.001],
    ["Shape 侵蚀", "shape", 0, 1, 0.01],
    ["细节强度", "detail", 0, 1, 0.01],
    ["高度轮廓", "heightBias", 0.05, 2, 0.05],
    ["天气对比", "weatherExponent", 0.1, 4, 0.1],
    ["覆盖柔度", "filterWidth", 0.05, 1, 0.01]
  ] as const) {
    panel.bind(layerFolder, {
      label,
      read: () => environment.weather.snapshot().layers[index]![key],
      write: (value) => patchLayer(index, { [key]: value }),
      options: { min, max, step }
    });
  }
}
const opticsFolder = panel.folder("云光学", false, weatherFolder);
panel.bind(opticsFolder, {
  label: "散射系数",
  read: () => environment.weather.snapshot().scattering,
  write: (scattering) => environment.weather.configure({ scattering }),
  options: { min: 0, max: 2, step: 0.05 }
});
panel.bind(opticsFolder, {
  label: "吸收系数",
  read: () => environment.weather.snapshot().absorption,
  write: (absorption) => environment.weather.configure({ absorption }),
  options: { min: 0, max: 1, step: 0.01 }
});
panel.action(weatherFolder, "恢复云参数", () => {
  environment.weather.configure({
    enabled: true,
    coverage: 0.45,
    layers: initialLayers,
    wind: [10, 0],
    scattering: 1,
    absorption: 0
  });
  density = 1;
});

const geometryFolder = panel.folder("Geometry / visibility", false);
panel.bind(geometryFolder, {
  label: "LOD SSE (px)",
  read: () => renderer?.packed_visibility_sse_threshold ?? 0.5,
  write: (v) => {
    if (renderer) renderer.packed_visibility_sse_threshold = v;
  },
  options: { min: 0.1, max: 16, step: 0.1 }
});
panel.bind(geometryFolder, {
  label: "HZB 剔除",
  read: () => renderer?.packed_visibility_hzb_enabled ?? true,
  write: (v) => {
    if (renderer) renderer.packed_visibility_hzb_enabled = v;
  }
});
panel.bind(geometryFolder, {
  label: "Cone 剔除",
  read: () => renderer?.packed_visibility_cone_enabled ?? true,
  write: (v) => {
    if (renderer) renderer.packed_visibility_cone_enabled = v;
  }
});
const geometryViews = Object.fromEntries(
  RENDER_DEBUG_VIEW_OPTIONS.filter(
    (v) =>
      ["none", "meshlet-id", "lod-cluster-level", "visibility-key", "base-color", "shading-normal"].includes(
        v.view
      ) && v.status !== "unsupported"
  ).map((v) => [v.label, v.view])
);
panel.bind(geometryFolder, {
  label: "几何调试视图",
  read: () => renderer?.render_debug_view ?? "none",
  write: (v) => {
    if (renderer) renderer.render_debug_view = v as RenderDebugViewName;
  },
  options: { options: geometryViews }
});
panel.action(geometryFolder, "恢复精细几何", () => {
  if (renderer) {
    renderer.packed_visibility_sse_threshold = 0.5;
    renderer.render_debug_view = "none";
  }
});

const sunlight = panel.folder("Sun / Atmosphere", false);
for (const [label, read, write, min, max] of [
  [
    "太阳方位 (°)",
    () => azimuth,
    (v: number) => {
      azimuth = v;
      sun();
    },
    0,
    360
  ],
  [
    "太阳高度 (°)",
    () => elevation,
    (v: number) => {
      elevation = v;
      sun();
    },
    -12,
    85
  ],
  [
    "太阳强度",
    () => sunScale,
    (v: number) => {
      sunScale = v;
      sun();
    },
    0,
    3
  ]
] as const) {
  panel.bind(sunlight, { label, read, write, options: { min, max, step: 0.1 } });
}
panel.bind(sunlight, {
  label: "天空亮度",
  read: () => environment.skyLuminanceScale,
  write: (v) => environment.setSkyLuminanceScale(v),
  options: { min: 0, max: 3, step: 0.05 }
});
panel.bind(sunlight, {
  label: "几何阴影 / VSM",
  read: () => renderer?.shadowVisibilityEnabled ?? true,
  write: (v) => {
    if (renderer) renderer.shadowVisibilityEnabled = v;
  }
});

const materialFolder = panel.folder("材质 / 透明", false);
panel.bind(materialFolder, {
  label: "透明 alpha",
  read: () => world.transparentMaterials[0]!.diffuse_color.a,
  write: (v) => world.setOpacity(v),
  options: { min: 0, max: 1, step: 0.01 }
});
panel.action(materialFolder, "高 alpha 交叉 (.95)", () => {
  world.setOpacity(0.95);
  resetCamera();
});
panel.action(materialFolder, "恢复半透明 (.55)", () => world.setOpacity(0.55));
for (const [label, material] of [
  ["粗糙球 roughness", world.rough],
  ["光滑球 roughness", world.smooth],
  ["金属球 roughness", world.metal]
] as const) {
  panel.bind(materialFolder, {
    label,
    read: () => material.roughness_factor,
    write: (v) => {
      material.roughness_factor = v;
    },
    options: { min: 0.02, max: 1, step: 0.01 }
  });
}
panel.bind(materialFolder, {
  label: "Prefix 预算 (MiB)",
  read: () => environment.weather.snapshot().prefixBudgetBytes / 1048576,
  write: (v) => environment.weather.configure({ prefixBudgetBytes: v * 1048576 }),
  options: { options: { "1": 1, "8": 8, "16": 16, "32": 32 } }
});

const display = panel.folder("Display / FSR / SSSR", false);
panel.bind(display, {
  label: "太阳光晕 / Bloom",
  read: () => renderer?.bloom_enabled ?? true,
  write: (value) => {
    if (renderer) renderer.bloom_enabled = value;
  }
});
panel.bind(display, {
  label: "FSR3",
  read: () => renderer?.fsr3_enabled ?? true,
  write: (v) => {
    if (!renderer) return;
    if (!v) renderer.setResolutionScale(1);
    renderer.fsr3_enabled = v;
  }
});
panel.bind(display, {
  label: "渲染比例",
  read: () => renderer?.resolutionEvidence().renderScale ?? 1,
  write: (v) => {
    if (!renderer) return;
    if (v < 1) renderer.fsr3_enabled = true;
    renderer.setResolutionScale(v);
  },
  options: { min: 0.5, max: 1, step: 0.05 }
});
panel.bind(display, {
  label: "SSSR",
  read: () => renderer?.screenSpaceReflectionsSettings.enabled ?? true,
  write: (enabled) => renderer?.setScreenSpaceReflectionsSettings({ enabled })
});
panel.bind(display, {
  label: "固定曝光",
  read: () => renderer?.fixedExposure ?? 16,
  write: (v) => renderer?.setFixedExposure(v),
  options: { min: 0.25, max: 32, step: 0.25 }
});
panel.action(display, "截图", () =>
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob),
      link = document.createElement("a");
    link.href = url;
    link.download = "weather-valley.png";
    link.click();
    URL.revokeObjectURL(url);
  })
);
const diagnostics = panel.folder("Diagnostics", false);
const reportElement = document.createElement("pre");
reportElement.style.cssText = "font-size:11px;white-space:pre-wrap;overflow-wrap:anywhere";
panel.content(diagnostics, reportElement);
function report() {
  return {
    ready,
    failed,
    metadata: world.metadata,
    frame: renderer?.frame_count ?? 0,
    time: environment.timeSeconds,
    weather: environment.weather.snapshot(),
    fog: { ...world.media.settings, look: selectedLook, volumeCount: world.scene.volumetrics.volumes.length },
    camera: [camera.position.x, camera.position.y, camera.position.z],
    resolution: renderer?.resolutionEvidence(),
    deviceLost: renderer?.deviceLost ?? false,
    pipelines: renderer?.device ? renderer.pipelinePreparationEvidence() : null,
    geometry: { sse: renderer?.packed_visibility_sse_threshold, debug: renderer?.render_debug_view }
  };
}
panel.onRefresh(
  () => {
    reportElement.textContent = JSON.stringify({ scene: report(), gpu: performanceSummary() }, null, 2);
  },
  { folder: diagnostics, intervalMs: 2000 }
);
let fpsAt = performance.now(),
  fpsFrame = 0;
panel.metric("Submitted FPS", () => {
  const now = performance.now(),
    count = renderer?.frame_count ?? 0;
  const fps = ((count - fpsFrame) * 1000) / Math.max(1, now - fpsAt);
  fpsAt = now;
  fpsFrame = count;
  return ready ? fps.toFixed(1) : "--";
});
type HostTick = { at: number; raf: number; cpu: number; before: number; after: number };
let hostSamples: HostTick[] | null = null;
let lastRafAt = 0;
const distribution = (values: number[]) => {
  const samples = values.filter(Number.isFinite).sort((a, b) => a - b);
  return {
    samples: samples.length,
    mean: samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length : null,
    p50: samples.length ? samples[Math.ceil(samples.length * 0.5) - 1] : null,
    p95: samples.length ? samples[Math.ceil(samples.length * 0.95) - 1] : null,
    max: samples.at(-1) ?? null
  };
};
let profiling = false;
let performanceResult: Record<string, unknown> | null = null;
function performanceSummary(): Record<string, unknown> | null {
  if (!performanceResult) return null;
  const { perFrame, graph, ...summary } = performanceResult;
  return summary;
}
async function capturePerformance(
  frames = 90,
  instrumentation: "full" | "work" | "span" | "off" = "full"
): Promise<unknown> {
  if (!Number.isSafeInteger(frames) || frames < 1 || frames > 90)
    throw new RangeError("采样帧数须为 1..90（Live 保留 120 帧）");
  if (!renderer || !ready || profiling) throw new Error("Renderer未就绪或正在采样");
  const owner = renderer,
    mode = owner.devtoolsPort.read.status().mode;
  profiling = true;
  const keys = new Set(readDevToolsFrames(owner.devtools, 256).map((f) => JSON.stringify(f.key)));
  const deadline = performance.now() + 180000;
  let unsubscribe = () => {};
  try {
    if (instrumentation === "off") {
      owner.devtoolsPort.control.mode("off");
    } else {
      owner.devtoolsPort.control.mode("live");
      const profile = prepareRendererProfile(owner.devtools, {
        mode: "live",
        timestampEveryAttempts: 1,
        commandSpan: true,
        geometryHeaders: instrumentation === "work",
        vsmHeaders: instrumentation === "work",
        producerGroups:
          instrumentation === "work" ? ["work", "weather"] : instrumentation === "full" ? ["work"] : []
      });
      if (instrumentation === "span") {
        const id = "weather-command-span-only";
        if (!owner.devtools.profile(id))
          owner.devtools.registerProfile(
            { ...owner.devtools.profile(profile)!, id, timestampScopes: [227] },
            []
          );
        owner.devtools.selectProfile(id);
      } else {
        owner.devtools.selectProfile(profile);
      }
    }
    // Profile selection may compile diagnostic pipelines. Warm actual submitted
    // frames before starting host throughput; never report compilation as FPS.
    const preparationAt = performance.now();
    const warmFrame = owner.frame_count + 3;
    while (owner.frame_count < warmFrame) {
      if (disposed || failed || performance.now() > deadline) throw new Error("诊断管线准备未完成");
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    const preparationMs = performance.now() - preparationAt;
    const target = owner.frame_count + frames;
    hostSamples = [];
    const submissionTimes: number[] = [];
    const submitted = () => submissionTimes.push(performance.now());
    owner.onFrameFinished.add(submitted);
    unsubscribe = () => owner.onFrameFinished.remove(submitted);
    const inputStart = {
      scene: report(),
      graph: owner.mainFrameGraphEvidence()?.cacheKey,
      playing,
      diagnosticTimeStep
    };
    const startFrame = owner.frame_count,
      started = performance.now();
    const admissionBefore = owner.frameSubmissionEvidence();
    while (owner.frame_count < target) {
      if (disposed || failed || performance.now() > deadline) throw new Error("GPU采样未完成");
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    const ended = performance.now(),
      endFrame = owner.frame_count;
    owner.onFrameFinished.remove(submitted);
    const host = hostSamples;
    hostSamples = null;
    const admissionAfter = owner.frameSubmissionEvidence();
    await owner.device.queue.onSubmittedWorkDone();
    // Let the existing asynchronous timestamp reader publish; no scene work readback.
    // Wait for the exact submitted range to settle, not an assumed readback delay.
    const drainDeadline = performance.now() + 10000;
    while (
      instrumentation !== "off" &&
      readDevToolsFrames(owner.devtools, 256).some(
        (f) =>
          f.context.rendererFrameIndex >= startFrame &&
          f.context.rendererFrameIndex < endFrame &&
          (f.timings.some((t) => t.status === "pending") || f.metrics.some((m) => m.status === "pending"))
      )
    ) {
      if (performance.now() > drainDeadline) {
        throw new Error("诊断回读未在期限内完成");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const captured = readDevToolsFrames(owner.devtools, 256).filter(
      (f) =>
        !keys.has(JSON.stringify(f.key)) &&
        f.context.rendererFrameIndex >= startFrame &&
        f.context.rendererFrameIndex < endFrame &&
        f.outcome === "submitted"
    );
    const groups = new Map<string, number[]>();
    const validGpuFrames: typeof captured = [];
    const perFrame: Record<string, unknown>[] = [];
    const normal: number[] = [],
      iblUpdate: number[] = [],
      residual: number[] = [];
    const cpuGroups = new Map<string, number[]>();
    for (const frame of captured) {
      const accounting = gpuFrameIntervals(owner.devtools.catalog, frame);
      const valid = instrumentation === "span" ? accounting.commandMs !== null : accounting.complete;
      if (valid) {
        validGpuFrames.push(frame);
      }
      const sums = new Map<string, number>();
      const cpuSums = new Map<string, number>();
      let command: number | null = null,
        totalNative = 0,
        ibl = 0;
      const unavailable: Record<string, number> = {};
      for (const t of frame.timings) {
        const scope = owner.devtools.catalog.scope(t.scopeId);
        if (t.status !== "available" || t.durationMs === null) {
          unavailable[t.status] = (unavailable[t.status] ?? 0) + 1;
          continue;
        }
        if (scope.domain === "cpu") {
          cpuSums.set(scope.name, (cpuSums.get(scope.name) ?? 0) + t.durationMs);
          continue;
        }
        if (t.scopeId === 227) command = t.durationMs;
        if (scope.role === "production" && t.parentTimingIndex === null) totalNative += t.durationMs;
        if (t.scopeId === 136 || (t.scopeId >= 252 && t.scopeId <= 255)) ibl += t.durationMs;
        const key =
          (
            {
              136: "Cloud IBL (capture + filtering)",
              252: "Cloud IBL capture",
              253: "Cloud IBL diffuse",
              254: "Cloud IBL source mips",
              255: "Cloud IBL GGX",
              248: "Cloud solar transport",
              249: "Cloud view integration / reset",
              250: "Cloud temporal reconstruction",
              251: "Cloud demand",
              265: "Fog source / light records",
              266: "Fog current coefficients",
              267: "Fog light receiver union"
            } as Record<number, string>
          )[t.scopeId] ?? (t.scopeId === 227 ? "Command span" : scope.name);
        if (scope.role !== "production" && t.scopeId !== 227) continue;
        sums.set(key, (sums.get(key) ?? 0) + t.durationMs);
      }
      for (const [key, value] of cpuSums) {
        const values = cpuGroups.get(key) ?? [];
        values.push(value);
        cpuGroups.set(key, values);
      }
      if (command !== null && valid) {
        (ibl > 0 ? iblUpdate : normal).push(command);
        if (instrumentation !== "span" && accounting.unattributedMs !== null)
          residual.push(accounting.unattributedMs);
      }
      perFrame.push({
        frame: frame.context.rendererFrameIndex,
        serial: frame.context.submissionSerial,
        issued: frame.issuedAtHostMs,
        completed: frame.completionObservedAtHostMs,
        wall: frame.cpuEndMs === null ? null : frame.cpuEndMs - frame.cpuBeginMs,
        command,
        nativeSum: totalNative,
        uncovered: accounting.unattributedMs,
        accounting: { ...accounting, intervals: undefined },
        valid,
        metrics: frame.metrics,

        key: frame.key,
        timings: frame.timings,
        iblUpdate: ibl > 0,
        gpu: Object.fromEntries(sums),
        cpu: Object.fromEntries(cpuSums),
        unavailable,
        gaps: frame.incompleteReasons
      });
      if (!valid) continue;
      for (const [key, value] of sums) {
        const samples = groups.get(key) ?? [];
        samples.push(value);
        groups.set(key, samples);
      }
    }
    performanceResult = {
      inputStart,
      inputEnd: { scene: report(), graph: owner.mainFrameGraphEvidence()?.cacheKey },
      output: owner.resolutionEvidence(),
      configuration: {
        clouds: environment.weather.snapshot().enabled,
        sssr: owner.screenSpaceReflectionsSettings.enabled,
        vsm: owner.shadowVisibilityEnabled,
        sse: owner.packed_visibility_sse_threshold,
        fsr: owner.fsr3_enabled,
        diagnosticMode: instrumentation,
        deviceFeatures: [...owner.device.features]
      },
      playing,
      time: environment.timeSeconds,
      diagnosticTimeStep,
      frames: captured.length,
      validGpuFrames: validGpuFrames.length,
      invalidGpuFrames: captured.length - validGpuFrames.length,
      graph: owner.mainFrameGraphEvidence(),
      temporal: owner.temporalHistoryEvidence(),
      camera: report().camera,
      instrumentation,
      preparationMs,
      host: {
        submitted: endFrame - startFrame,
        elapsedMs: ended - started,
        fps: ((endFrame - startFrame) * 1000) / (ended - started),
        rafInterval: distribution(host.map((v) => v.raf)),
        renderCall: distribution(host.map((v) => v.cpu)),
        renderedCalls: distribution(host.filter((v) => v.after > v.before).map((v) => v.cpu)),
        deferredCalls: host.filter((v) => v.after === v.before).length,
        submissionInterval: distribution(submissionTimes.slice(1).map((v, i) => v - submissionTimes[i]!)),
        admissionBefore,
        admissionAfter
      },
      total: {
        allCommand: distribution([...normal, ...iblUpdate]),
        regularCommand: instrumentation !== "span" && instrumentation !== "off" ? distribution(normal) : null,
        iblUpdateCommand:
          instrumentation !== "span" && instrumentation !== "off" ? distribution(iblUpdate) : null,
        uncovered: instrumentation !== "span" && instrumentation !== "off" ? distribution(residual) : null
      },
      cpu: [...cpuGroups].map(([scope, values]) => ({ scope, ...distribution(values) })),
      perFrame,

      rows: [...groups]
        .map(([name, executed]) => {
          const values = perFrame
            .filter((f) => f.valid)
            .map((f) => (f.gpu as Record<string, number>)[name] ?? 0);
          return {
            owner: name,
            executedFrames: executed.length,
            frequency: executed.length / Math.max(1, validGpuFrames.length),
            conditional: distribution(executed),
            ...distribution(values)
          };
        })
        .sort((a, b) => (b.mean ?? 0) - (a.mean ?? 0))
    };
    reportElement.textContent = JSON.stringify(performanceSummary(), null, 2);
    return performanceResult;
  } finally {
    unsubscribe();
    hostSamples = null;
    profiling = false;
    if (!disposed) owner.devtoolsPort.control.mode(mode === "off" ? "off" : "live");
  }
}
panel.action(
  diagnostics,
  "采样 GPU 分布（90帧）",
  async () => {
    await capturePerformance();
  },
  () => profiling
);
panel.action(
  diagnostics,
  "采样云工作量（诊断变体，90帧）",
  async () => {
    await capturePerformance(90, "work");
  },
  () => profiling
);
panel.action(
  diagnostics,
  "仅测完整 GPU command（90帧）",
  async () => {
    await capturePerformance(90, "span");
  },
  () => profiling
);
panel.action(
  diagnostics,
  "关闭诊断测实际 FPS（90帧）",
  async () => {
    await capturePerformance(90, "off");
  },
  () => profiling
);
panel.action(
  diagnostics,
  "导出逐帧采样 JSON",
  () => {
    if (!performanceResult) throw new Error("请先采样");
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(performanceResult, null, 2)], { type: "application/json" })
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "weather-performance.json";
    link.click();
    URL.revokeObjectURL(url);
  },
  () => profiling || performanceResult === null
);

function resize(): void {
  if (!renderer) return;
  renderer.resize(Math.max(320, innerWidth), Math.max(240, innerHeight));
  camera.aspect = innerWidth / innerHeight;
  camera.update();
  orbit.updateViewportSize();
}
function frame(now: number): void {
  if (disposed) return;
  requestAnimationFrame(frame);
  const delta = last ? Math.min((now - last) / 1000, 0.1) : 0;
  last = now;
  if (!ready || !renderer) return;
  try {
    orbit.update(delta);
    if (playing) {
      if (diagnosticTimeStep === null) {
        environment.setTimeSeconds(environment.timeSeconds + delta * speed);
      } else if (renderer.frame_count !== diagnosticTimeFrame) {
        diagnosticTimeFrame = renderer.frame_count;
        environment.setTimeSeconds(environment.timeSeconds + diagnosticTimeStep);
      }
    }
    if (moving) {
      motionTime += delta;
      world.updateMotion(motionTime, true);
    }
    const before = renderer.frame_count,
      at = performance.now();
    renderer.render(world.scene, camera, delta);
    if (before === 0 && renderer.frame_count > 0) {
      phase.textContent = "24 km 山谷 · 太阳光柱 / 材质与透明";
      elapsed.textContent = `${((performance.now() - started) / 1000).toFixed(1)} s`;
    }
    if (hostSamples)
      hostSamples.push({
        at,
        raf: now - lastRafAt,
        cpu: performance.now() - at,
        before,
        after: renderer.frame_count
      });
    lastRafAt = now;
  } catch (error) {
    fail(error);
  }
}
async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("需要支持 WebGPU 的浏览器");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU context");
  resetCamera();
  sun();
  phase.textContent = "初始化 WebGPU / 天气资源…";
  renderer = new Renderer({
    enableVsm: true,
    autoExposure: false,
    fixedExposure: Number(new URLSearchParams(location.search).get("exposure") ?? 16),
    renderScale: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: true },
    surfelGi: { enabled: false },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  renderer.bloom_enabled = true;
  renderer.packed_visibility_sse_threshold = 0.5;
  await renderer.initialize({ context });
  resize();
  renderer.device.addEventListener("uncapturederror", (event) => fail(event.error));
  panel.onDispose(await mountDemoDevTools(renderer));
  phase.textContent = "准备地形、材质与 M4 联合介质管线…";
  world.attachGallery();
  await renderer.prepare(world.scene);
  ready = true;
  fpsAt = performance.now();
  fpsFrame = renderer.frame_count;
  panel.setEnabled(true);
  phase.textContent = "等待最终管线与首帧提交…";
  requestAnimationFrame(frame);
}
Object.assign(window, {
  weatherModuleDemo: {
    report,
    setLook,
    setMedia: (input: Partial<typeof world.media.settings>) => {
      Object.assign(world.media.settings, input);
      world.media.apply();
      panel.invalidate();
    },
    resetCamera,
    capturePerformance,
    diagnosticFrames: () => (renderer ? readDevToolsFrames(renderer.devtools, 256) : []),
    setDiagnosticCamera: (position: [number, number, number], target: [number, number, number]) => {
      if (![...position, ...target].every(Number.isFinite)) {
        throw new RangeError("Invalid diagnostic camera");
      }
      camera.position.set(...position);
      orbit.target.set(...target);
      camera.lookAt({ x: target[0], y: target[1], z: target[2] });
      camera.update();
      orbit.reset();
      renderer?.invalidateTemporalHistory();
    },
    setDiagnosticTimeStep: (step: number | null) => {
      if (step !== null && (!Number.isFinite(step) || step <= 0 || step > 0.1)) {
        throw new RangeError("Diagnostic step must be null or 0 < step <= 0.1 seconds");
      }
      diagnosticTimeStep = step;
      diagnosticTimeFrame = -1;
    },
    setDiagnosticTime: (time: number) => environment.setTimeSeconds(time),
    configureDisplay: (input: {
      scale?: number;
      sssr?: boolean;
      vsm?: boolean;
      sse?: number;
      fsr?: boolean;
      bloom?: boolean;
    }) => {
      if (!renderer) throw new Error("Renderer未就绪");
      if (input.scale !== undefined) renderer.setResolutionScale(input.scale);
      if (input.sssr !== undefined) renderer.setScreenSpaceReflectionsSettings({ enabled: input.sssr });
      if (input.vsm !== undefined) renderer.shadowVisibilityEnabled = input.vsm;
      if (input.fsr !== undefined) renderer.fsr3_enabled = input.fsr;
      if (input.bloom !== undefined) renderer.bloom_enabled = input.bloom;
      if (input.sse !== undefined) renderer.packed_visibility_sse_threshold = input.sse;
    },
    setSun: (input: { azimuth: number; elevation: number; strength?: number }) => {
      azimuth = input.azimuth;
      elevation = input.elevation;
      if (input.strength !== undefined) sunScale = input.strength;
      sun();
      panel.invalidate();
    },
    setPlaying: (value: boolean) => {
      playing = value;
    },
    setOpacity: world.setOpacity,
    setWeather: (input: Parameters<typeof environment.weather.configure>[0]) =>
      environment.weather.configure(input)
  }
});
window.addEventListener("resize", resize);
window.addEventListener(
  "pagehide",
  () => {
    disposed = true;
    ready = false;
    orbit.dispose();
    panel.dispose();
    renderer?.destroy();
  },
  { once: true }
);
void start().catch(fail);
