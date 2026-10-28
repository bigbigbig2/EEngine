import { readDevToolsFrames, prepareRendererProfile } from "../../../OEngine/src/devtools/index.ts";
import { OrbitControls, PerspectiveCamera, Renderer, Scene, RenderDebugView } from "../../../OEngine/src/index.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { getRenderDebugViewStatus } from "../../../OEngine/src/debug/RenderDebugView.ts";
import { exampleImageKernels } from "../../shared/image-kernels";
import { loadCookedScene } from "../../lib/cooked-scene";
import { dungeonResourceBudget } from "../dungeon-warkarma-texture-compression/resource-budget";

const element = <T extends HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing AO lab element #${id}`);
  return value as T;
};
const canvas = element<HTMLCanvasElement>("viewport");
const select = (id: string) => element<HTMLSelectElement>(id);
const input = (id: string) => element<HTMLInputElement>(id);
const scene = new Scene();
const camera = new PerspectiveCamera();
camera.fov_degrees = 55;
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
  const halfFov = Math.atan(Math.tan(camera.fov_degrees * Math.PI / 360) * Math.min(1, camera.aspect));
  const distance = r / Math.sin(halfFov) * 1.12;
  camera.near = Math.max(0.01, r / 5000);
  camera.far = r * 20;
  orbit.minDistance = r / 1000;
  orbit.maxDistance = r * 15;
  camera.transform.position.set(c[0] + distance * 0.6, c[1] + distance * 0.5,
    c[2] + distance * Math.sqrt(0.39));
  orbit.target.set(c[0], c[1], c[2]);
  camera.transform.lookAt(orbit.target);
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
  const enabled = input("enabled").checked;
  if (!enabled && select("view").value.startsWith("ao-")) {
    select("view").value = RenderDebugView.AmbientOcclusion;
  }
  for (const option of select("view").options) {
    option.disabled = !enabled && option.value.startsWith("ao-");
  }
  renderer.setAmbientOcclusionSettings({
    enabled,
    radiusMeters: Number(input("radius").value),
    metersPerWorldUnit: Number(input("scale").value),
    strength: Number(input("strength").value),
    finalValuePower: Number(input("power").value),
    quality: select("quality").value as "medium" | "high",
    denoisePasses: Number(select("denoise").value) as 0 | 1 | 2 | 3,
  });
  renderer.fsr3_enabled = input("temporal").checked;
  renderer.temporal_jitter_enabled = input("temporal").checked;
  renderer.render_debug_view = select("view").value as RenderDebugView;
  element("hint").textContent = renderer.render_debug_view === RenderDebugView.None
    ? "切换最终 AO 与完整画面，观察墙角、门框和地面接触处。"
    : getRenderDebugViewStatus(renderer.render_debug_view).reason;
  scene.physical_environment.setLightingDiagnostic(select("lighting").value as "all" | "diffuse-only", false);
  settingsFrame = renderer.frame_count;
}

function report() {
  return {
    ready, disposed, failure,
    source: "dungeon_warkarma.glb / offline cooked",
    sceneSource: cooked?.manifest.source ?? null,
    cook: cooked?.manifest.evidence ?? null,
    frame: renderer?.frame_count ?? 0,
    settingsFrame,
    view: select("view").value,
    viewport: { width: canvas.width, height: canvas.height, dpr: devicePixelRatio },
    resolution: initialized && !disposed ? renderer?.resolutionEvidence() ?? null : null,
    adapter: initialized ? renderer?.adapter_info ?? null : null,
    capabilities: initialized ? renderer?.capabilities ?? null : null,
    fixedExposure: Number(input("exposure").value),
    temporal: initialized && !disposed ? renderer?.temporalHistoryEvidence() ?? null : null,
    camera: { position: camera.transform.position.toArray(), target: orbit.target.toArray() },
    ao: renderer?.ambientOcclusionSettings ?? null,
    refinement: initialized && !disposed ? renderer?.sceneRefinementEvidence(scene) ?? null : null,
    diagnostics: renderer?{deviceLost:renderer.deviceLost,rejectedCallbacks:renderer.devtools.rejectedCallbacks}:null,
    memory: initialized && !disposed ? renderer?.memoryEvidence() ?? null : null,
    frames: renderer?readDevToolsFrames(renderer.devtools).filter(frame=>frame.context.rendererFrameIndex>settingsFrame+30):[],
  };
}

function status() {
  return { ready, disposed, failure, frame: renderer?.frame_count ?? 0,
    phase: element("phase").textContent,
    refinement: initialized && !disposed ? renderer?.sceneRefinementEvidence(scene)?.phase : null };
}

async function release(): Promise<void> {
  return releasePromise ??= (async () => {
    disposed = true;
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
  })();
}

function fail(error: unknown): void {
  if (disposed) return;
  failure = error instanceof Error ? error.stack ?? error.message : String(error);
  element("error").textContent = failure;
  element("phase").textContent = "失败";
  console.error(error);
  void release().catch((releaseError) => {
    element("error").textContent += `\nRelease: ${String(releaseError)}`;
    console.error(releaseError);
  });
}

function frame(time: number): void {
  if (!renderer || disposed) return;
  try {
    const delta = Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
    lastTime = time;
    orbit.update(delta);
    renderer.render(camera, scene, delta);
    if (renderer.deviceLost) throw new Error("WebGPU device lost");
    if (!ready && renderer.sceneRefinementEvidence(scene)?.phase === "view-settled") {
      ready = true;
      element("phase").textContent = "就绪 · 完整 Dungeon 场景";
    }
    raf = requestAnimationFrame(frame);
  } catch (error) { fail(error); }
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas unavailable");
  const imageTextureKernels = await exampleImageKernels();
  if (disposed) return;
  renderer = new Renderer({
    imageTextureKernels,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: false,
    enablePhysicalEnvironment: true,
    autoExposure: false,
    fixedExposure: 5,
    renderScale: 1,
    ambientOcclusion: { enabled: true, quality: "high", denoisePasses: 1 },
    screenSpaceReflections: { enabled: false },
    surfaceCacheGi: { enabled: false },
  });
  initializing = renderer.initialize({ context }).then(() => { initialized = true; });
  await initializing;
  if (disposed) return;
  renderer.fsr3_enabled = false;
  // The AO lab compares full-resolution pixels at 1:1 CSS scale, independent of OS DPR.
  renderer.pixel_ratio = 1;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  void mountDemoDevTools(renderer);
  resize();
  applySettings();
  loading = loadCookedScene(renderer, scene, new URL("/integrated/dungeon-warkarma-texture-compression/assets/cooked/", location.href).href,
    abort.signal, (message) => { element("phase").textContent = message; },
    dungeonResourceBudget(null).geometryCapacityBytes);
  cooked = await loading;
  if (disposed) return;
  resetCamera();
  lastTime = performance.now();
  raf = requestAnimationFrame(frame);
}

for (const id of ["view", "enabled", "quality", "radius", "scale", "strength", "power", "denoise", "lighting", "temporal"]) {
  element(id).addEventListener("change", () => { try { applySettings(); } catch (error) { fail(error); } });
}
input("profile").addEventListener("change", () => {
  const enabled = input("profile").checked;
  if(renderer){renderer.devtools.selectProfile(prepareRendererProfile(renderer.devtools,{mode:"live",timestampEveryAttempts:1}));renderer.devtools.setMode(enabled?"live":"off");}
  settingsFrame = renderer?.frame_count ?? 0;
});
element("reset").addEventListener("click", resetCamera);
input("exposure").addEventListener("change", () => {
  try { renderer?.setFixedExposure(Number(input("exposure").value)); } catch (error) { fail(error); }
});
element("dispose").addEventListener("click", () => {
  void release().catch((error) => {
    failure = `Release: ${String(error)}`;
    element("error").textContent = failure;
    console.error(error);
  });
});
element("capture").addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "xegtao-diagnostic.json";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
const refresh = window.setInterval(() => {
  if (disposed) { clearInterval(refresh); return; }
  const data = report();
  element("metrics").textContent = JSON.stringify({ frame: data.frame, ao: data.ao,
    refinement: data.refinement?.phase, diagnostics: data.diagnostics }, null, 2);
}, 1000);
window.addEventListener("resize", resize);
window.addEventListener("pagehide", () => { void release().catch(console.error); }, { once: true });
// Validation-only callback: pause RAF while diagnostics observe the real scene.
// Algorithms and diagnostic pipelines remain in validation/, outside this example.
async function inspect<T>(diagnostic: (renderer: Renderer, renderOnce: () => void, camera: PerspectiveCamera) => Promise<T>): Promise<T> {
  if (!renderer || !ready || disposed) throw new Error("AO diagnostics require a ready scene");
  cancelAnimationFrame(raf);
  try {
    return await diagnostic(renderer, () => renderer!.render(camera, scene, 1 / 60), camera);
  } finally {
    if (!disposed) {
      lastTime = performance.now();
      raf = requestAnimationFrame(frame);
    }
  }
}
Object.assign(window, { __aoLab: { report, status, dispose: release, inspect } });
void start().catch(fail);
