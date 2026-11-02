import { exampleImageKernels } from "../../shared/image-kernels";
import { createDevToolsHost, DEMO_CAPTURE_BUDGET } from "../../shared/devtools-host.ts";
import {
  load_environment_map,
  OrbitControls,
  PerspectiveCamera,
  ProjectionMappingType,
  Renderer,
  Scene
} from "../../../engine/src/index.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";

const element = <T extends HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing hello-hdr-gltf element #${id}`);
  return value as T;
};

const canvas = element<HTMLCanvasElement>("viewport");
const phase = element("phase");
const sceneState = element("scene-state");
const fpsOutput = element("quick-fps");
const errorOutput = element("error");
const panel = element("debug-panel");
const panelToggle = element<HTMLButtonElement>("panel-toggle");
const toneMapping = element<HTMLSelectElement>("tone-mapping");
const exposure = element<HTMLInputElement>("exposure");
const exposureValue = element("exposure-value");
const backgroundIntensity = element<HTMLInputElement>("background-intensity");
const backgroundIntensityValue = element("background-intensity-value");
const backgroundBlur = element<HTMLInputElement>("background-blur");
const backgroundBlurValue = element("background-blur-value");
const resetCamera = element<HTMLButtonElement>("reset-camera");

const scene = new Scene();
const camera = new PerspectiveCamera();
camera.fovDegrees = 45;
camera.near = 0.001;
camera.far = 10;
camera.position.set(-0.06, 0.06, 0.085);
camera.lookAt({ x: 0, y: 0.033, z: 0 });
const orbit = new OrbitControls(camera, canvas);
orbit.target.set(0, 0.033, 0);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.enablePan = false;
orbit.minDistance = 0.025;
orbit.maxDistance = 0.2;
orbit.reset();

let renderer: Renderer | undefined;
let running = false;
let disposed = false;
let lastTime = performance.now();
let lastFpsTime = lastTime;
let submittedFrameAtSample = 0;
let cookedScene: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let defaultCameraPosition = [-0.06, 0.06, 0.085];
let defaultCameraTarget = [0, 0.033, 0];
const loadAbort = new AbortController();
const startupMarks: Record<string, number> = {};
const devtoolsEnabled = new URLSearchParams(location.search).get("devtools") !== "0";
const diagnosticHost = devtoolsEnabled;
let devtoolsHost: ReturnType<typeof createDevToolsHost> | undefined;
let sourceEvidence: unknown = null;
let failure: string | null = null;
let teardown: unknown = null;
let lastReport: ReturnType<typeof diagnosticReport> | undefined;
const gpuErrors: string[] = [];

function observeDevice(): void {
  renderer!.device.addEventListener("uncapturederror", (event) => {
    if (gpuErrors.length < 64) gpuErrors.push(event.error.message);
  });
}

function diagnosticReport() {
  return {
    source: sourceEvidence,
    failure,
    gpuErrors: [...gpuErrors],
    running,
    disposed,
    marks: { ...startupMarks },
    frame: renderer?.frame_count ?? 0,
    refinement: renderer?.sceneRefinementEvidence(scene) ?? null,
    memory: renderer?.graphics ? renderer.memoryEvidence() : null,
    accounting: renderer?.graphics?.resource_accounting.snapshot() ?? null,
    geometry: renderer?.sourcePublicationEvidence() ?? null,
    texture: renderer?.graphics?.texture_residency_if_created?.evidence() ?? null,
    camera: {
      position: [camera.position.x, camera.position.y, camera.position.z],
      target: [orbit.target.x, orbit.target.y, orbit.target.z]
    },
    renderState: renderer
      ? {
          vsm: renderer.shadowVisibilityEnabled,
          ao: renderer.ambientOcclusionSettings,
          ssr: renderer.screenSpaceReflectionsSettings,
          temporal: renderer.fsr3_enabled,
          bloom: renderer.bloom_enabled,
          resolution: renderer.resolutionEvidence(),
          stages: renderer.mainFrameGraphEvidence()?.program.stages ?? []
        }
      : null,
    teardown
  };
}

async function releaseDiagnostic(): Promise<void> {
  if (disposed) return;
  devtoolsHost?.disposeUi();
  running = false;
  const owner = renderer;
  if (owner?.device && cookedScene) {
    await cookedScene.dispose();
    await owner.device.queue.onSubmittedWorkDone();
    await Promise.resolve();
    const texture = owner.graphics.texture_residency_if_created?.evidence();
    teardown = {
      texture,
      textureOwnerZero:
        !texture ||
        (texture.allocatedBytes === 0 &&
          texture.residentTextureCount === 0 &&
          texture.retiringTextureCount === 0 &&
          texture.pendingTextureCount === 0 &&
          texture.quarantinedTextureCount === 0 &&
          (!texture.virtual ||
            (texture.virtual.sources === 0 &&
              texture.virtual.resident === 0 &&
              texture.virtual.stagingBytes === 0))),
      geometry: owner.sourcePublicationEvidence()
    };
  }
  lastReport = diagnosticReport();
  disposed = true;
  orbit.dispose();
  releaseScene();
}

/** Explicit diagnostic action using the real Renderer recovery, not a simulated device callback. */
async function recoverDiagnostic(): Promise<{ previousSession: string; session: string }> {
  if (!renderer || disposed) throw new Error("HDR Renderer is not active");
  running = false;
  devtoolsHost?.disposeUi();
  const previous = renderer;
  const session = previous.devtoolsPort.read.sessionId;
  previous.device.destroy();
  await previous.device.lost;
  renderer = await previous.recoverAfterDeviceLoss();
  observeDevice();
  // The example's authored profile is reapplied through the same public setters.
  renderer.packed_visibility_hzb_enabled = false;
  renderer.packed_visibility_current_hzb_late_recheck_enabled = false;
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.setToneMapping(toneMapping.value as "engine" | "neutral" | "aces" | "reinhard");
  updateExposure();
  updateBackground();
  resize();
  lastTime = performance.now();
  running = true;
  return { previousSession: session, session: renderer.devtoolsPort.read.sessionId };
}

function markStartup(name: string): void {
  startupMarks[name] = performance.now();
  performance.mark(`hello-hdr-gltf/${name}`);
}

function releaseScene(): void {
  loadAbort.abort();
  if (cookedScene) {
    void cookedScene.dispose().catch(() => {});
    cookedScene = undefined;
  }
  renderer?.destroy();
}

function setPhase(message: string): void {
  phase.textContent = message;
}

function resize(): void {
  if (!renderer) return;
  renderer.resize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.update();
  orbit.updateViewportSize();
}

function fail(reason: unknown): void {
  if (disposed) return;
  running = false;
  failure = reason instanceof Error ? reason.message : String(reason);
  releaseScene();
  setPhase("初始化失败");
  errorOutput.textContent = reason instanceof Error ? reason.message : String(reason);
  console.error(reason);
}

function updateBackground(): void {
  if (!renderer) return;
  const intensity = Number(backgroundIntensity.value);
  const blur = Number(backgroundBlur.value);
  backgroundIntensityValue.textContent = intensity.toFixed(2);
  backgroundBlurValue.textContent = blur.toFixed(2);
  renderer.setAuthoredBackgroundSettings({ exposure: intensity, blur });
}

function updateExposure(): void {
  if (!renderer) return;
  const value = Number(exposure.value);
  exposureValue.textContent = value.toFixed(2);
  renderer.setFixedExposure(value);
}

function resetView(): void {
  camera.position.set(defaultCameraPosition[0], defaultCameraPosition[1], defaultCameraPosition[2]);
  camera.lookAt({ x: defaultCameraTarget[0], y: defaultCameraTarget[1], z: defaultCameraTarget[2] });
  camera.update();
  orbit.target.set(defaultCameraTarget[0], defaultCameraTarget[1], defaultCameraTarget[2]);
  orbit.reset();
}

function frame(time: number): void {
  if (disposed) return;
  requestAnimationFrame(frame);
  if (!running || !renderer) return;
  const delta = Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
  lastTime = time;
  orbit.update(delta);
  renderer.render(scene, camera, delta);
  if (!canvas.dataset.refinement) {
    const refinement = renderer.sceneRefinementEvidence(scene);
    if (refinement?.phase === "view-settled") {
      markStartup("view-settled");
      setPhase("就绪 · 拖动旋转，滚轮缩放");
      canvas.dataset.refinement = JSON.stringify({
        marks: startupMarks,
        refinement,
        renderer: renderer.initializationEvidence(scene),
        geometry: renderer?.sourcePublicationEvidence(),
        memory: renderer.memoryEvidence()
      });
    }
  }
  if (time - lastFpsTime >= 500) {
    const elapsed = time - lastFpsTime;
    const submitted = renderer.frame_count - submittedFrameAtSample;
    fpsOutput.textContent = `${Math.round((submitted * 1000) / elapsed)} FPS`;
    submittedFrameAtSample = renderer.frame_count;
    lastFpsTime = time;
  }
}

async function start(): Promise<void> {
  markStartup("start");
  if (!navigator.gpu) throw new Error("当前浏览器没有 WebGPU，请使用支持 WebGPU 的浏览器。");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU canvas context。");

  const environmentReady = load_environment_map(
    "/modules/hello-hdr-gltf/assets/venice_sunset_1k.hdr",
    ProjectionMappingType.Equirectangular,
    loadAbort.signal
  );
  void environmentReady.catch(fail);
  setPhase("初始化原生 HDR 管线");
  const kernels = await exampleImageKernels();
  markStartup("kernels-ready");
  loadAbort.signal.throwIfAborted();
  renderer = new Renderer({
    imageTextureKernels: kernels,
    autoExposure: false,
    fixedExposure: Number(exposure.value),
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    renderScale: 1,
    ...(diagnosticHost ? { devtoolsBudget: DEMO_CAPTURE_BUDGET } : {})
  });
  renderer.packed_visibility_hzb_enabled = false;
  renderer.packed_visibility_current_hzb_late_recheck_enabled = false;
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  await renderer.initialize({ context });
  if (diagnosticHost) observeDevice();
  markStartup("renderer-ready");
  if (loadAbort.signal.aborted) {
    renderer.destroy();
    loadAbort.signal.throwIfAborted();
  }
  renderer.setToneMapping(toneMapping.value as "engine" | "neutral" | "aces" | "reinhard");

  resize();

  setPhase("加载离线烘焙场景 (Offline Cooked AssetRelease)");
  markStartup("scene-load-started");
  scene.lights.environment = await environmentReady;

  cookedScene = await loadCookedScene(
    renderer,
    scene,
    new URL("/modules/hello-hdr-gltf/assets/cooked/", window.location.origin).href,
    loadAbort.signal,
    setPhase
  );
  loadAbort.signal.throwIfAborted();

  sourceEvidence = {
    schema: cookedScene.manifest.schema,
    bounds: cookedScene.manifest.bounds,
    placements: cookedScene.manifest.placements,
    images: cookedScene.manifest.images.length
  };

  const { center, radius } = cookedScene.framing;
  defaultCameraTarget = [center[0], center[1], center[2]];
  defaultCameraPosition = [center[0] - 0.06, center[1] + 0.027, center[2] + 0.085];
  camera.position.set(defaultCameraPosition[0], defaultCameraPosition[1], defaultCameraPosition[2]);
  camera.lookAt({ x: defaultCameraTarget[0], y: defaultCameraTarget[1], z: defaultCameraTarget[2] });
  camera.update();
  orbit.target.set(defaultCameraTarget[0], defaultCameraTarget[1], defaultCameraTarget[2]);
  orbit.minDistance = Math.max(radius * 0.4, 0.02);
  orbit.maxDistance = Math.max(radius * 5, 0.3);
  orbit.reset();

  markStartup("textures-ready");
  markStartup("material-pipelines-ready");
  markStartup("scene-published");
  loadAbort.signal.throwIfAborted();
  void cookedScene.settled().then(() => undefined, fail);
  running = true;
  lastTime = performance.now();
  lastFpsTime = lastTime;
  submittedFrameAtSample = renderer.frame_count;
  const owner = renderer;
  owner.onFrameFinished.addOne(() => {
    void owner.device.queue.onSubmittedWorkDone().then(() => {
      if (disposed || renderer !== owner) return;
      markStartup("first-completed-frame");
      canvas.dataset.initialization = JSON.stringify({
        marks: startupMarks,
        renderer: owner.initializationEvidence(scene),
        texture: owner.graphics.texture_residency.evidence(),
        preparation: owner.texturePreparationEvidence(),
        geometry: renderer?.sourcePublicationEvidence(),
        memory: owner.memoryEvidence()
      });
    }, fail);
  });
  requestAnimationFrame(frame);
  setPhase("就绪 · 拖动旋转，滚轮缩放");
  sceneState.textContent = "Venice Mask (Cooked) · Venice Sunset HDR";
}

panelToggle.addEventListener("click", () => {
  const collapsed = panel.classList.toggle("collapsed");
  panelToggle.setAttribute("aria-expanded", String(!collapsed));
  panelToggle.textContent = collapsed ? "+" : "−";
});
toneMapping.addEventListener("change", () =>
  renderer?.setToneMapping(toneMapping.value as "engine" | "neutral" | "aces" | "reinhard")
);
exposure.addEventListener("input", updateExposure);
backgroundIntensity.addEventListener("input", updateBackground);
backgroundBlur.addEventListener("input", updateBackground);
resetCamera.addEventListener("click", resetView);
window.addEventListener("resize", resize);
window.addEventListener(
  "pagehide",
  () => {
    devtoolsHost?.disposeUi();
    disposed = true;
    running = false;
    orbit.dispose();
    releaseScene();
  },
  { once: true }
);

if (diagnosticHost) {
  devtoolsHost = createDevToolsHost({
    renderer: () => renderer,
    report: () => (lastReport ? { ...lastReport, disposed, teardown, failure } : diagnosticReport()),
    release: releaseDiagnostic,
    setCamera(position, target, cut) {
      camera.position.set(...position);
      orbit.target.set(...target);
      orbit.reset();
      camera.update();
      if (cut) renderer?.invalidateTemporalHistory();
    },
    closeView() {
      camera.position.set(-0.024, 0.043, 0.034);
      orbit.target.set(0, 0.033, 0);
      orbit.reset();
      camera.update();
      renderer?.invalidateTemporalHistory();
    }
  });
  Object.assign(window, { rendererDevTools: { ...devtoolsHost, recoverDevice: recoverDiagnostic } });
}

void start().catch(fail);
