import {
  Renderer,
  PerspectiveCamera,
  OrbitControls,
  RENDER_DEBUG_VIEW_OPTIONS,
  type RenderDebugViewName
} from "../../../engine/src/index.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";
import { downloadJson, photograph, presetButtons } from "../../shared/showcase-ui.ts";
import {
  createTransparencyScene,
  GALLERY_CAMERA,
  TRANSPARENCY_PRESETS,
  type TransparencyPreset
} from "./scene.ts";
import "./style.css";

const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const loading = document.querySelector<HTMLElement>("#loading")!;
const phase = document.querySelector<HTMLElement>("#phase")!;
const world = createTransparencyScene();
const panel = new ExampleDebugPanel({
  title: "Transparency Lab",
  subtitle: "Alpha blend / four nearest layers + weighted tail"
});
panel.setVisible(false);
const camera = new PerspectiveCamera({ aspect: innerWidth / innerHeight });
camera.near = 0.05;
camera.far = 200;
camera.fovDegrees = 45;
const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.minDistance = 3;
orbit.maxDistance = 60;
orbit.maxPolarAngle = Math.PI * 0.48;
orbit.stopListenToKeyEvents();
let renderer: Renderer | undefined,
  ready = false,
  failed = false,
  disposed = false,
  last = 0,
  time = 0;
let firstFrameMs: number | null = null;
const started = performance.now();
let captureRequested = false;
const loadingTimer = setInterval(() => {
  document.querySelector("#elapsed")!.textContent = `${((performance.now() - started) / 1000).toFixed(1)} s`;
}, 250);
function resetCamera() {
  const c =
    world.settings.preset === "gallery"
      ? GALLERY_CAMERA
      : { position: [6.5, 5.5, 19] as const, target: [0, 3.6, 0] as const };
  camera.position.set(c.position[0], c.position[1], c.position[2]);
  orbit.target.set(c.target[0], c.target[1], c.target[2]);
  camera.lookAt({ x: c.target[0], y: c.target[1], z: c.target[2] });
  camera.update();
  orbit.reset();
  renderer?.invalidateTemporalHistory();
}
const selectButtons = presetButtons(TRANSPARENCY_PRESETS, setPreset);
function setPreset(id: TransparencyPreset) {
  world.setPreset(id);
  if (renderer) {
    renderer.bloom_enabled = false;
    renderer.shadowVisibilityEnabled = true;
    renderer.setFixedExposure(12);
    renderer.setScreenSpaceReflectionsSettings({ enabled: true });
    renderer.fsr3_enabled = true;
    renderer.setResolutionScale(1);
  }
  resetCamera();
  selectButtons(
    id,
    TRANSPARENCY_PRESETS[id],
    id === "stress"
      ? "压力模式 · 32 层大面积重叠 · 请用 GPU Capture 测量真实成本"
      : "Native PBR alpha blend · K=4 ordered near layers · Weighted far tail · No refraction"
  );
  updatePlay();
  panel.invalidate();
}
function updatePlay() {
  const button = document.querySelector<HTMLButtonElement>("#play")!;
  button.textContent = world.settings.moving ? "Pause" : "Animate";
  button.setAttribute("aria-pressed", String(world.settings.moving));
}
function report() {
  return {
    ready,
    failed,
    disposed,
    frame: renderer?.frame_count ?? 0,
    firstFrameMs,
    settings: { ...world.settings },
    transparency: world.evidence(),
    resolution: renderer?.resolutionEvidence(),
    camera: [camera.position.x, camera.position.y, camera.position.z],
    pipelines: renderer?.device ? renderer.pipelinePreparationEvidence() : null,
    deviceLost: renderer?.deviceLost ?? false,
    weatherEnabled: false,
    fogEnabled: false
  };
}
const perf = createPerformanceCapture({
  getRenderer: () => renderer,
  isReady: () => ready,
  isDisposed: () => disposed,
  hasFailed: () => failed,
  report,
  isPlaying: () => world.settings.moving,
  timeSeconds: () => time,
  cloudsEnabled: () => false
});
const materials = panel.folder("Material & Alpha", true);
panel.bind(materials, {
  label: "Preset",
  read: () => world.settings.preset,
  write: setPreset,
  options: {
    options: Object.fromEntries(Object.entries(TRANSPARENCY_PRESETS).map(([id, title]) => [title, id]))
  }
});
for (const [label, key, min, max, step] of [
  ["Alpha", "alpha", 0, 0.99, 0.01],
  ["Roughness", "roughness", 0.02, 1, 0.01],
  ["Metallic", "metallic", 0, 1, 0.01]
] as const)
  panel.bind(materials, {
    label,
    read: () => world.settings[key],
    write: (v) => {
      world.settings[key] = v;
      world.setMaterial();
    },
    options: { min, max, step }
  });
panel.bind(materials, {
  label: "层数 / 非 Gallery",
  read: () => world.settings.layers,
  write: (v) => {
    world.settings.layers = v;
    world.layout();
  },
  disabled: () => world.settings.preset === "gallery",
  options: { min: 1, max: 32, step: 1 }
});
panel.bind(materials, {
  label: "动态交叉",
  read: () => world.settings.moving,
  write: (v) => {
    world.settings.moving = v;
    if (!v) world.layout();
    updatePlay();
  }
});
panel.note(
  materials,
  "BLEND 着色，不是物理玻璃：没有折射、Transmission 或透明太阳投影。四个最近量化深度层顺序合成，更远层为加权近似；双面球贡献前后表面。实体可通过 VSM 遮挡透明表面的直射光。"
);
const lighting = panel.folder("Lighting & Display", false);
panel.bind(lighting, {
  label: "VSM 实体阴影",
  read: () => renderer?.shadowVisibilityEnabled ?? true,
  write: (v) => {
    if (renderer) renderer.shadowVisibilityEnabled = v;
  }
});
panel.bind(lighting, {
  label: "SSSR 实体反射",
  read: () => renderer?.screenSpaceReflectionsSettings.enabled ?? true,
  write: (enabled) => renderer?.setScreenSpaceReflectionsSettings({ enabled })
});
panel.note(
  lighting,
  "SSSR 对地板与实体工作；不声称透明折射、透明命中或透明专用反射。透明 PBR 使用既有物理天空 IBL。"
);
panel.bind(lighting, {
  label: "固定曝光",
  read: () => renderer?.fixedExposure ?? 12,
  write: (v) => renderer?.setFixedExposure(v),
  options: { min: 0.5, max: 32, step: 0.25 }
});
panel.bind(lighting, {
  label: "FSR3 / Temporal",
  read: () => renderer?.fsr3_enabled ?? true,
  write: (v) => {
    if (renderer) renderer.fsr3_enabled = v;
  }
});
panel.bind(lighting, {
  label: "Bloom / 独立后处理",
  read: () => renderer?.bloom_enabled ?? false,
  write: (v) => {
    if (renderer) renderer.bloom_enabled = v;
  }
});
const geometry = panel.folder("Geometry & OIT Diagnostics", false);
panel.bind(geometry, {
  label: "LOD SSE px",
  read: () => renderer?.packed_visibility_sse_threshold ?? 0.5,
  write: (v) => {
    if (renderer) renderer.packed_visibility_sse_threshold = v;
  },
  options: { min: 0.1, max: 8, step: 0.1 }
});
panel.bind(geometry, {
  label: "Renderer debug",
  read: () => renderer?.render_debug_view ?? "none",
  write: (v) => {
    if (renderer) renderer.render_debug_view = v as RenderDebugViewName;
  },
  options: {
    options: Object.fromEntries(
      RENDER_DEBUG_VIEW_OPTIONS.filter((v) => v.status !== "unsupported").map((v) => [v.label, v.view])
    )
  }
});
panel.note(
  geometry,
  "OIT 不暴露可伪造的算法切换；层数改变实际 scene 对象。完整透明 work / pass 时间由既有 DevTools 采集。"
);
panel.action(geometry, "恢复镜头", resetCamera);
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
  () => downloadJson(perf.result, "transparency-performance.json"),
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
    time += delta;
    world.update(time);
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
      photograph(canvas, `transparency-${world.settings.preset}.png`);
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
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("需要 WebGPU 浏览器");
  setPreset("gallery");
  renderer = new Renderer({
    enableVsm: true,
    autoExposure: false,
    fixedExposure: 12,
    renderScale: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: true },
    surfelGi: { enabled: false },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  renderer.bloom_enabled = false;
  renderer.packed_visibility_sse_threshold = 0.5;
  await renderer.initialize({ context });
  renderer.device.addEventListener("uncapturederror", (e) => fail(e.error));
  resize();
  phase.textContent = "Preparing pavilion materials & OIT…";
  await renderer.prepare(world.scene);
  panel.onDispose(await mountDemoDevTools(renderer));
  ready = true;
  metricAt = performance.now();
  metricFrame = renderer.frame_count;
  panel.setEnabled(true);
  requestAnimationFrame(frame);
}
document.querySelector<HTMLButtonElement>("#play")!.onclick = () => {
  world.settings.moving = !world.settings.moving;
  if (!world.settings.moving) world.layout();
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
  orbit.dispose();
  panel.dispose();
  try {
    if (renderer && !renderer.deviceLost) await renderer.releaseScene(world.scene);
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
  transparencyDemo: {
    report,
    setPreset,
    setLayers: (v: number) => {
      if (!Number.isSafeInteger(v) || v < 1 || v > 32) throw new RangeError("Layers 1..32");
      world.settings.layers = v;
      world.layout();
    },
    capturePerformance: perf.capture,
    diagnosticFrames: perf.frames,
    setMoving: (v: boolean) => {
      world.settings.moving = v;
      if (!v) world.layout();
      updatePlay();
    },
    dispose,
    hideUI: (v: boolean) => document.body.classList.toggle("clean", v)
  }
});
void start().catch(fail);
