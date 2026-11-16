import { Renderer, Scene, PerspectiveCamera, OrbitControls, FirstPersonControls } from "../../../engine/src/index.ts";
import { loadAssetRelease, type AssetReleaseScene, type AssetReleaseAttachment } from "../../../engine/src/assets.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { createPerformanceCapture } from "../../shared/performance-capture.ts";

interface Viewpoint { id: string; label: string; eye: number[]; target: number[]; fov: number }
interface SceneInfo { releaseId: string; authoredRoots: number; cameras: Viewpoint[]; source: { triangles: number } }
const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const phase = document.querySelector<HTMLElement>("#phase")!;
const loading = document.querySelector<HTMLElement>("#loading")!;
const cameraSelect = document.querySelector<HTMLSelectElement>("#camera")!;
const weatherSelect = document.querySelector<HTMLSelectElement>("#weather")!;
const exposure = document.querySelector<HTMLInputElement>("#exposure")!;
const query = new URLSearchParams(location.search);
const MiB = 1024 ** 2;
const scene = new Scene();
const camera = new PerspectiveCamera({ fovDegrees: 60, near: .05, far: 400, aspect: 16 / 9 });
const orbit = new OrbitControls(camera, canvas);
const walk = new FirstPersonControls(camera, canvas);
walk.enabled = false;
walk.movementSpeed = 3;
walk.enableSpeedWheel = true;
orbit.minDistance = .15;
orbit.maxDistance = 350;
const abort = new AbortController();
const errors: string[] = [];
const started = performance.now();
let renderer: Renderer | undefined;
let source: AssetReleaseScene | undefined;
let attachment: AssetReleaseAttachment | undefined;
let info: SceneInfo;
let pacing: ExampleFramePacing | undefined;
let frameId = 0, timer = 0, firstFrameMs: number | null = null;
let observedBytes = 0, observedRanges = 0, attachMs = 0;
let initialized = false, ready = false, paused = false, closed = false;
let failure: string | null = null, selectedCamera = "dense-forest", selectedWeather = "daylight";
let closeTask: Promise<void> | undefined;
let teardown: unknown = null;
const performanceCapture = createPerformanceCapture({ getRenderer: () => renderer,
  isReady: () => ready, isDisposed: () => closed, hasFailed: () => failure !== null,
  report, isPlaying: () => false, timeSeconds: () => 0, cloudsEnabled: () => false });

function fail(error: unknown) {
  if (closed || failure) return;
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  loading.hidden = false;
  loading.classList.add("failed");
  phase.textContent = `森林加载已停止：${failure.split("\n")[0]}`;
  console.error(error);
}
function viewpoint(id: string) {
  const view = info.cameras.find(v => v.id === id);
  if (!view) throw new Error(`Unknown forest viewpoint ${id}`);
  selectedCamera = id;
  cameraSelect.value = id;
  camera.position.set(view.eye[0], view.eye[1], view.eye[2]);
  orbit.target.set(view.target[0], view.target[1], view.target[2]);
  camera.fovDegrees = view.fov;
  camera.lookAt(orbit.target);
  camera.update();
  orbit.reset();
  walk.lookAt(orbit.target);
  walk.stop();
  renderer?.invalidateTemporalHistory();
}
function weather(id: string) {
  if (!["daylight", "golden", "mist", "backlight"].includes(id)) throw new Error("Unknown forest lighting");
  selectedWeather = id;
  weatherSelect.value = id;
  const environment = scene.physical_environment;
  environment.setSource("physical");
  environment.setSolarEnabled(true);
  const direction = id === "backlight" ? [-.63, .3, -.716] : id === "golden" || id === "mist"
    ? [.55, .27, .79] : [.39036003, .8922514, .22306285];
  const length = Math.hypot(...direction);
  environment.setSun(direction.map(v => v / length) as [number, number, number], [1.474, 1.8504, 1.91198]);
  environment.setSkyLuminanceScale(1);
  environment.weather.configure({ enabled: false });
  const beta = id === "mist" ? .004 : .00012;
  scene.volumetrics.configureHeight({ enabled: id === "mist", scattering: [beta * .9, beta * .94, beta],
    extinction: [beta, beta, beta], baseHeight: 1, heightFalloff: .12, maxDistance: 300,
    g: .25, solarLighting: true, localLighting: false, shadows: true });
  renderer?.invalidateTemporalHistory();
}
function report() {
  const activeRenderer = initialized ? renderer : undefined;
  return { schema: "pine-forest-showcase-v1", phase: phase.textContent, failure, ready, closed,
    releaseId: source?.release.root.releaseId, sourceTriangles: source?.product.sourceTriangles,
    authoredRoots: info?.authoredRoots, placements: source?.product.placements,
    attachedPlacements: attachment?.placements ?? 0, cells: attachment?.cells ?? 0,
    camera: selectedCamera, eye: [camera.position.x, camera.position.y, camera.position.z],
    weather: selectedWeather, exposure: Number(exposure.value), frame: activeRenderer?.frame_count ?? 0,
    firstFrameMs, attachMs, observedAssetBytes: observedBytes, observedRanges,
    adapter: activeRenderer?.adapter_info, resolution: activeRenderer?.resolutionEvidence(),
    sse: activeRenderer?.packed_visibility_sse_threshold,
    source: source?.evidence(), publication: activeRenderer?.sourcePublicationEvidence(),
    streaming: activeRenderer?.geometryStreamingEvidence(scene), refinement: activeRenderer?.sceneRefinementEvidence(scene),
    materialQuality: activeRenderer?.graphics.materialQuality,
    bootstrapShading: activeRenderer?.sceneUsesBootstrapShading(scene),
    postEffects: { bloom: activeRenderer?.bloom_enabled, fsr: activeRenderer?.fsr3_enabled,
      jitter: activeRenderer?.temporal_jitter_enabled },
    memory: !closed ? activeRenderer?.memoryEvidence() : null,
    geometry: activeRenderer && !closed ? geometryProductGpuBudgetEvidence(activeRenderer.device) : null,
    effects: { vsm: activeRenderer?.shadowVisibilityEnabled, ao: activeRenderer?.ambientOcclusionSettings.enabled,
      gi: activeRenderer?.surfelGiSettings.enabled, ssr: activeRenderer?.screenSpaceReflectionsSettings.enabled },
    errors: [...errors], teardown };
}
async function detach() {
  paused = true;
  attachment?.detach();
  attachment = undefined;
  await renderer?.releaseScene(scene);
}
async function resume() {
  if (!source || attachment || closed) return;
  attachment = await source.attach(scene, abort.signal);
  if (attachment.placements !== source.product.placements) throw new Error("森林重挂实例目录不完整");
  await renderer!.prepare(scene);
  paused = false;
}
async function close() {
  if (closeTask) return closeTask;
  closed = true;
  abort.abort();
  cancelAnimationFrame(frameId);
  clearInterval(timer);
  pacing?.dispose();
  orbit.dispose();
  walk.dispose();
  return closeTask = (async () => {
    await detach();
    await source?.close();
    if (renderer) {
      await renderer.device.queue.onSubmittedWorkDone();
      const device = renderer.device;
      renderer.destroy();
      teardown = geometryProductGpuBudgetEvidence(device);
    }
  })();
}
async function start() {
  if (!navigator.gpu) throw new Error("需要支持 WebGPU 的 Chrome 浏览器");
  const response = await fetch("/__pine/scene-info.json", { signal: abort.signal });
  if (!response.ok) throw new Error("森林发布包尚未准备好，请运行 npm run prepare:pine-forest");
  info = await response.json();
  for (const view of info.cameras) cameraSelect.add(new Option(view.label, view.id));
  renderer = new Renderer({ imageTextureKernels: await exampleImageKernels(),
    materialQuality: "Reference",
    autoExposure: false, fixedExposure: Number(query.get("exposure") ?? 7), renderScale: 1,
    enableVsm: false, enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false }, screenSpaceReflections: { enabled: false }, surfelGi: { enabled: false },
    // Allow one main View generation to retire while its replacement is prepared.
    frameGeometry: { maxBytes: 64 * MiB, ownerMaxBytes: 2048 * MiB },
    geometryProducts: { metadataBytes: 256 * MiB, cpuMetadataBytes: 1024 * MiB,
      residency: { requestedProfile: "HighEnd", configuredCapacityBytes: 1024 * MiB,
        configuredBankBytes: 256 * MiB, configuredResidentDescriptorBytes: 128 * MiB,
        // 4 x 128 MiB for 371.5 MiB of decoded Render pages, with room for
        // alignment/fragmentation. Avoid growth-driven View rebuild at startup.
        initialBankBytes: 128 * MiB, queryCpuBytes: 256 * MiB } }
  });
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU 画布");
  phase.textContent = "初始化天空与渲染器…";
  await renderer.initialize({ context });
  renderer.shadowVisibilityEnabled = false;
  initialized = true;
  renderer.device.addEventListener("uncapturederror", event => {
    errors.push(event.error.message);
    fail(event.error);
  });
  void renderer.device.lost.then(event => { if (!closed) fail(`GPU device lost: ${event.message}`); });
  renderer.pixel_ratio = 1;
  renderer.resize(1920, 1080);
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  exposure.value = query.get("exposure") ?? "7";
  viewpoint(query.get("camera") ?? "dense-forest");
  weather(query.get("weather") ?? "daylight");
  phase.textContent = "读取完整森林目录…";
  source = await loadAssetRelease(new URL("/__pine/release.json", location.href).href, abort.signal, event => {
    observedBytes += event.bytes; observedRanges += event.ranges;
  }, { geometryMetadataBytes: 1024 * MiB, locatorCacheBytes: 16 * MiB, activePlacementCapacity: 2_097_152 });
  if (source.release.root.releaseId !== info.releaseId) throw new Error("森林目录版本不匹配");
  const at = performance.now();
  attachment = await source.attach(scene, abort.signal);
  attachMs = performance.now() - at;
  if (attachment.placements !== source.product.placements) throw new Error("森林实例目录不完整");
  phase.textContent = "准备完整森林模型与常驻材质…";
  await renderer.prepare(scene);
  phase.textContent = "准备森林首帧…";
  pacing = new ExampleFramePacing("interactive", delta => {
    if (walk.enabled) walk.update(delta); else orbit.update(delta);
    camera.update();
  }, (now, delta) => {
    if (!renderer || closed || failure || paused) return false;
    const before = renderer.frame_count;
    const at = performance.now();
    renderer.render(scene, camera, delta);
    performanceCapture.record(now, at, performance.now() - at, before, renderer.frame_count);
    return renderer.frame_count > before;
  });
  renderer.onFrameAvailable.add(() => {
    try { pacing?.ready(performance.now()); } catch (error) { fail(error); }
  });
  renderer.onFrameFinished.add(() => {
    pacing?.submitted(performance.now());
  });
  const animate = (now: number) => {
    if (closed) return;
    try { pacing?.raf(now); } catch (error) { fail(error); }
    frameId = requestAnimationFrame(animate);
  };
  frameId = requestAnimationFrame(animate);
  timer = window.setInterval(() => {
    if (closed || failure) return;
    if (!ready && renderer?.sceneRefinementEvidence(scene)?.firstCompletedAtMs != null) {
      ready = true;
      firstFrameMs = performance.now() - started;
      loading.hidden = true;
      phase.textContent = "森林已加载";
    }
    if (!ready || !document.querySelector("details")!.open) return;
    document.querySelector("#status")!.textContent = JSON.stringify(report(), null, 2);
  }, 1500);
}
cameraSelect.addEventListener("change", () => viewpoint(cameraSelect.value));
weatherSelect.addEventListener("change", () => weather(weatherSelect.value));
document.querySelector<HTMLSelectElement>("#navigation")!.addEventListener("change", event => {
  walk.enabled = (event.target as HTMLSelectElement).value === "walk";
  orbit.enabled = !walk.enabled;
  if (walk.enabled) walk.lookAt(orbit.target); else orbit.reset();
  document.querySelector("#hint")!.textContent = walk.enabled ? "点击画面 · WASD 行走 · Q/E 升降 · Shift 加速 · Esc 释放" : "拖动环绕 · 滚轮缩放";
});
exposure.addEventListener("input", () => renderer?.setFixedExposure(Number(exposure.value)));
document.querySelector("#pause")!.addEventListener("click", event => {
  paused = !paused;
  (event.target as HTMLButtonElement).textContent = paused ? "继续" : "暂停";
});
document.querySelector("#capture")!.addEventListener("click", () => canvas.toBlob(blob => {
  if (!blob) return;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob); link.download = `pine-forest-${selectedCamera}.png`; link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}));
document.querySelector("#export")!.addEventListener("click", () => {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" }));
  link.download = "pine-forest-diagnostics.json"; link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
document.addEventListener("visibilitychange", () => pacing?.setVisible(document.visibilityState === "visible"));
window.addEventListener("pagehide", () => { void close().catch(console.error); });
Object.assign(window, { __pineForest: { report, viewpoint, weather, detach, resume, close,
  capturePerformance: performanceCapture.capture,
  pause(value: boolean) { paused = value; },
  observeFrames(listener: () => void) {
    if (!renderer) throw new Error("Renderer unavailable");
    const owner = renderer;
    owner.onFrameFinished.add(listener);
    return () => owner.onFrameFinished.remove(listener);
  } } });
void start().catch(fail);
