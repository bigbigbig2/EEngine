import {
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  type RenderDebugViewName,
  Scene,
} from "../../../OEngine/src/index.ts";
import { VSM_DEMO_PRESET, setupVsmControls } from "../../shared/vsm-controls.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { setupAoControls } from "../../integrated/bistro-texture-compression/ao-controls.ts";
import { setupSssrControls } from "../../shared/sssr-controls.ts";
import {
  SURFACE_CACHE_GI_DEFAULTS,
  surfaceCacheGiSettings,
  type SurfaceCacheGiSettings,
} from "../../../OEngine/src/render/gi/SurfaceCacheGiSettings.ts";
import "./style.css";
import { loadCookedScene } from "../../lib/cooked-scene";
import { exampleImageKernels } from "../../shared/image-kernels";

interface SceneInfo {
  sourceSha256: string;
  cookedSourceSha256: string;
  bounds: { min: number[]; max: number[]; size: number[] };
  geometry: { triangles: number; primitives: number; materials: number; images: number };
  publication: { files: number; bytes: number };
}

type DebugName = SurfaceCacheGiSettings["debug"];
type ViewName = "overview" | "corridor" | "arch" | "balcony" | "contact" | "mask";
const base = "/modules/scgi-sponza/assets/";

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing SCGI Sponza element #${id}`);
  return value as T;
}

const canvas = element<HTMLCanvasElement>("viewport");
const phase = element("phase");
const status = element("status");
const metrics = element("metrics");
const mode = element<HTMLSelectElement>("mode");
const debug = element<HTMLSelectElement>("debug");
const view = element<HTMLSelectElement>("view");
const warmup = element<HTMLInputElement>("warmup");
const runButton = element<HTMLButtonElement>("run");
const scene = new Scene();
const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 100;
camera.fov_degrees = 55;
const controls = new FirstPersonControls(camera, canvas);
controls.dampingFactor = 1;
controls.enableSpeedWheel = false;
controls.movementSpeed = 2.5;

const views: Record<ViewName, { position: [number, number, number]; target: [number, number, number] }> = {
  overview: { position: [10.2, 5.4, 8.6], target: [0, 3.1, 0] },
  corridor: { position: [0.2, 3.0, 7.0], target: [0.1, 3.1, -5.5] },
  arch: { position: [-5.6, 3.0, 1.8], target: [-1.0, 3.5, 0.0] },
  balcony: { position: [5.9, 7.3, -2.5], target: [1.2, 5.6, -1.0] },
  contact: { position: [-2.8, 0.9, 2.8], target: [-1.2, 1.5, 1.0] },
  mask: { position: [7.8, 4.4, -5.0], target: [5.1, 4.2, -2.0] },
};

const gi = surfaceCacheGiSettings({
  ...SURFACE_CACHE_GI_DEFAULTS,
  enabled: true,
  resolution: 24,
  cascades: 3,
  patches: 16384,
  updates: 256,
  requests: 8192,
  bounceRequests: 512,
  voxelSize: 0.25,
  hemisphereSamples: 16,
  connectionSamples: 2,
  lightSamples: 64,
  batchRays: 4096,
  lookupTaps: 8,
  maximumLights: 32,
  primitiveCapacity: 8192,
  queryMaximumBytes: 128 * 1024 ** 2,
  gather: false,
  gatherTile: 12,
  gatherDirections: 16,
  gatherBatchRays: 65536,
  gatherDistance: 3,
  gatherUpdatePeriod: 4,
});

let renderer: Renderer | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let sceneInfo: SceneInfo | undefined;
let running = true;
let disposed = false;
let ready = false;
let raf = 0;
let lastTime = 0;
let frameAtReset = 0;
let lastError: string | null = null;
let paused = false;
let stepFrames = 0;
const sunDirection = [0.39036003, 0.8922514, 0.22306285] as const;
const sunIrradiance = [1.474, 1.8504, 1.91198] as const;

function setView(name: ViewName): void {
  const preset = views[name];
  camera.transform.position.set(...preset.position);
  controls.lookAt(...preset.target);
  controls.stop();
  controls.saveState();
  camera.update();
  renderer?.invalidateTemporalHistory();
}

function applyMode(): void {
  if (!renderer) return;
  const selected = mode.value;
  renderer.setSurfaceCacheGiSettings({
    ...gi,
    enabled: selected !== "off",
    gather: selected === "gather",
    debug: debug.value as DebugName,
  });
  renderer.invalidateTemporalHistory();
  phase.textContent = "正在应用 SCGI 设置";
}

function snapshot() {
  return {
    schemaVersion: 1,
    example: "scgi-sponza",
    capturedAt: new Date().toISOString(),
    source: sceneInfo,
    cookedSource: cooked?.manifest.source ?? null,
    frame: renderer?.frame_count ?? 0,
    submittedFramesSinceReset: (renderer?.frame_count ?? 0) - frameAtReset,
    mode: mode.value,
    debug: debug.value,
    view: view.value,
    camera: {
      position: camera.transform.position.toArray(),
      forward: camera.transform.forward.toArray(),
      near: camera.near,
      far: camera.far,
      fovDegrees: camera.fov_degrees,
    },
    settings: renderer?.surfaceCacheGiSettings ?? null,
    scgi: renderer?.surfaceCacheGiEvidence() ?? null,
    resolution: renderer?.resolutionEvidence() ?? null,
    memory: renderer?.memoryEvidence() ?? null,
    errors: lastError ? [lastError] : [],
    limitations: [
      "Static rigid opaque/masked Sponza only; transparency, animation and dynamic material mutation are intentionally out of scope.",
      "This observation module is not a SCGI quality or performance qualification.",
    ],
  };
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function capture(): void {
  const report = snapshot();
  download(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }), `scgi-sponza-frame-${report.frame}.json`);
  canvas.toBlob((blob) => {
    if (blob) download(blob, `scgi-sponza-frame-${report.frame}.png`);
  }, "image/png");
}

function updateMetrics(): void {
  if (!renderer) return;
  const evidence = renderer.surfaceCacheGiEvidence();
  const resolution = renderer.resolutionEvidence();
  metrics.textContent = [
    `frame: ${renderer.frame_count} (since reset ${renderer.frame_count - frameAtReset})`,
    `resolution: ${resolution.output.join("x")} / ${resolution.internal.join("x")}`,
    `SCGI: ${mode.value} · debug ${debug.value}`,
    evidence ? `owned: ${(evidence.currentOwnedBytes / 1024 ** 2).toFixed(1)} MiB` : "owned: not allocated",
    sceneInfo ? `mesh: ${sceneInfo.geometry.triangles.toLocaleString()} triangles · ${sceneInfo.geometry.materials} materials` : "",
    lastError ? `error: ${lastError}` : "",
  ].filter(Boolean).join("\n");
}

function fail(error: unknown): void {
  lastError = error instanceof Error ? error.message : String(error);
  running = false;
  status.textContent = lastError;
  status.dataset.state = "error";
  console.error(error);
  updateMetrics();
}

function resize(): void {
  if (!renderer || disposed) return;
  const width = document.documentElement.clientWidth;
  const height = document.documentElement.clientHeight;
  if (width < 1 || height < 1) return;
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function frame(time: number): void {
  if (!renderer || disposed) return;
  try {
    const delta = lastTime === 0 ? 1 / 60 : Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
    lastTime = time;
    controls.update(delta);
    if (running && (!paused || stepFrames > 0)) {
      renderer.render(camera, scene, delta);
      if (paused) stepFrames--;
    }
    if (renderer.deviceLost) throw new Error("WebGPU device lost");
    if (renderer.frame_count > 0) {
      ready = true;
      phase.textContent = ready ? "就绪 · 可观察 SCGI" : "准备中";
    }
    updateMetrics();
    raf = requestAnimationFrame(frame);
  } catch (error) {
    fail(error);
  }
}

async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("当前浏览器没有 WebGPU");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU canvas context");
  sceneInfo = (await (await fetch(base + "scene-info.json")).json()) as SceneInfo;
  const imageTextureKernels = await exampleImageKernels();
  renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 5,
    exposure: { lowPercentile: 0.6, highPercentile: 0.95, highlightHeadroom: 2 },
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: AO_DEMO_PRESET,
    screenSpaceReflections: SSSR_KITCHEN_PRESET,
    imageTextureKernels,
    surfaceCacheGi: gi,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
  });
  await renderer.initialize({ context });
  renderer.pixel_ratio = 1;
  renderer.bloom_enabled = false;
  renderer.setVsmSettings(VSM_DEMO_PRESET);
  renderer.setAmbientOcclusionSettings(AO_DEMO_PRESET);
  renderer.setScreenSpaceReflectionsSettings(SSSR_KITCHEN_PRESET);
  renderer.setFixedExposure(5);
  // PhysicalEnvironment validates the authored direction as a unit vector.
  scene.physical_environment.setSun(sunDirection, sunIrradiance.map((value) => value * 2.2) as [number, number, number]);
  scene.physical_environment.setSkyLuminanceScale(3);
  resize();
  setView("overview");
  controls.movementSpeed = 2.5;
  phase.textContent = "加载离线 cooked 场景…";
  cooked = await loadCookedScene(
    renderer,
    scene,
    new URL(base + "cooked/", location.href).href,
    new AbortController().signal,
    (message) => { phase.textContent = message; },
    256 * 1024 ** 2,
  );
  if (cooked.manifest.source.sha256 !== sceneInfo.cookedSourceSha256) {
    throw new Error("scene-info 与 cooked manifest source hash 不一致");
  }
  frameAtReset = renderer.frame_count;
  status.textContent = "固定 revision / 离线 cooked；仅静态刚体材质。";
  raf = requestAnimationFrame(frame);
  setupVsmControls(() => renderer, () => renderer?.invalidateTemporalHistory());
  const aoControls = setupAoControls(
    () => renderer,
    () => renderer?.invalidateTemporalHistory(),
    (value: RenderDebugViewName) => { if (renderer) renderer.render_debug_view = value; }
  );
  const sssrControls = setupSssrControls(() => renderer, () => renderer?.invalidateTemporalHistory());
  const effectSwitches = [
    ["vsm", (value: boolean) => { renderer!.shadowVisibilityEnabled = value; }],
    ["xegtao", (value: boolean) => { renderer!.setAmbientOcclusionSettings({ enabled: value }); }],
    ["ssr", (value: boolean) => { renderer!.setScreenSpaceReflectionsSettings({ enabled: value }); }],
    ["fsr3", (value: boolean) => { renderer!.fsr3_enabled = value; }],
    ["bloom", (value: boolean) => { renderer!.bloom_enabled = value; }],
    ["jitter", (value: boolean) => { renderer!.temporal_jitter_enabled = value; }],
    ["hzb", (value: boolean) => { renderer!.packed_visibility_hzb_enabled = value; }],
    ["cone", (value: boolean) => { renderer!.packed_visibility_cone_enabled = value; }],
  ] as const;
  for (const [id, apply] of effectSwitches) {
    const input = document.getElementById(id) as HTMLInputElement | null;
    if (!input) continue;
    const parameters = input.getAttribute("aria-controls");
    if (parameters) element(parameters).hidden = !input.checked;
    apply(input.checked);
    input.addEventListener("change", () => {
      const enabled = input.checked;
      if (parameters) element(parameters).hidden = !enabled;
      if (id === "fsr3" && !enabled) {
        renderer!.internal_resolution_scale = 1;
        (document.getElementById("render-scale") as HTMLInputElement | null)?.setAttribute("value", "1");
        renderer!.temporal_jitter_enabled = false;
      }
      apply(enabled);
      aoControls.refresh();
      sssrControls.refresh();
      renderer!.invalidateTemporalHistory();
    });
  }
  document.getElementById("debug-view")?.addEventListener("change", (event) => {
    if (renderer) renderer.render_debug_view = (event.target as HTMLSelectElement).value as RenderDebugViewName;
    aoControls.refresh();
    sssrControls.refresh();
  });
  document.getElementById("render-scale")?.addEventListener("change", (event) => {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(value) && renderer!.fsr3_enabled) {
      renderer!.internal_resolution_scale = value;
      camera.aspect = renderer!.aspect_ratio;
      camera.update();
      renderer!.invalidateTemporalHistory();
    }
  });
  document.getElementById("sun")?.addEventListener("change", (event) => {
    const value = Number((event.target as HTMLInputElement).value);
    scene.physical_environment.setSun(
      sunDirection,
      sunIrradiance.map((item) => item * value) as [number, number, number],
    );
    renderer!.invalidateTemporalHistory();
  });
  document.getElementById("sky")?.addEventListener("change", (event) => {
    scene.physical_environment.setSkyLuminanceScale(Number((event.target as HTMLInputElement).value));
    renderer!.invalidateTemporalHistory();
  });
}

function reset(): void {
  if (!renderer) return;
  renderer.setSurfaceCacheGiSettings({ enabled: false });
  renderer.invalidateTemporalHistory();
  renderer.resetExposure();
  renderer.setSurfaceCacheGiSettings({ ...gi, enabled: mode.value !== "off", gather: mode.value === "gather", debug: debug.value as DebugName });
  frameAtReset = renderer.frame_count;
  phase.textContent = "SCGI 已重置，等待新帧";
  updateMetrics();
}

async function step(): Promise<void> {
  if (!renderer) return;
  const wasRunning = running;
  running = true;
  renderer.render(camera, scene, 1 / 30);
  await renderer.device.queue.onSubmittedWorkDone();
  running = wasRunning;
  updateMetrics();
}

runButton.addEventListener("click", () => {
  running = !running;
  runButton.textContent = running ? "暂停" : "继续";
});
element<HTMLInputElement>("pause").addEventListener("change", (event) => {
  paused = (event.target as HTMLInputElement).checked;
  element<HTMLButtonElement>("step").disabled = !paused;
  stepFrames = 0;
});
element("step").addEventListener("click", () => {
  if (paused) stepFrames++;
});
mode.addEventListener("change", applyMode);
debug.addEventListener("change", applyMode);
view.addEventListener("change", () => setView(view.value as ViewName));
element("step").addEventListener("click", () => void step().catch(fail));
element("reset").addEventListener("click", reset);
element("capture").addEventListener("click", capture);
element("warmup").addEventListener("change", () => {
  const value = Math.max(1, Math.min(256, Number(warmup.value) || 32));
  warmup.value = String(value);
});
window.addEventListener("resize", resize);

window.scgiSponza = {
  snapshot,
  view: (name: ViewName) => setView(name),
  debug: (name: DebugName) => { debug.value = name; applyMode(); },
  reset,
  capture,
  compare: async () => {
    const count = Math.max(1, Math.min(256, Number(warmup.value) || 32));
    const wasRunning = running;
    running = true;
    for (let index = 0; index < count; index++) renderer?.render(camera, scene, 1 / 30);
    if (renderer) await renderer.device.queue.onSubmittedWorkDone();
    running = wasRunning;
    return snapshot();
  },
};

void start().catch(fail);

declare global {
  interface Window {
    scgiSponza: {
      snapshot: typeof snapshot;
      view: (name: ViewName) => void;
      debug: (name: DebugName) => void;
      reset: () => void;
      capture: () => void;
      compare: () => Promise<ReturnType<typeof snapshot>>;
    };
  }
}
