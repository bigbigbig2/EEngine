import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel, framingFromBounds } from "../../shared/panel-runtime.ts";
import { PhysicalSkyControls } from "../../shared/physical-sky-controls.ts";
import { OrbitControls, PerspectiveCamera, Renderer, SURFEL_GI_PRESETS } from "../../../engine/src/index.ts";
import { createSurfelScene, type SurfelScene } from "./scene.ts";
import { prepareRendererProfile, readDevToolsFrames } from "../../../engine/src/devtools.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "procedural",
  scene: () => content.scene
});
const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phase = document.getElementById("phase")!;
const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 150;
camera.fovDegrees = 45;
camera.position.set(0, 2.7, 10.5);
camera.lookAt({ x: 0, y: 2, z: 0 });
const orbit = new OrbitControls(camera, canvas);
orbit.target.set(0, 2, 0);
orbit.enableDamping = false;
orbit.reset();
const renderer = new Renderer({
  autoExposure: false,
  fixedExposure: 1,
  enablePhysicalEnvironment: true,
  enableVsm: true,
  ambientOcclusion: { enabled: false },
  screenSpaceReflections: { enabled: false },
  surfelGi: { ...SURFEL_GI_PRESETS.balanced, diagnostics: true }
});
let content = createSurfelScene("cornell");
const sky = new PhysicalSkyControls(
  () => content.scene.physical_environment,
  () => renderer
);
let ready = false;
let disposed = false;
let busy = false;
let animationTime = 0;
let pacing: ExampleFramePacing | undefined;
let frameId = 0;
let capturePending = false;
let completeCapture: (() => void) | undefined;
let disposeDevTools: (() => void) | undefined;
let sceneTask: Promise<void> | undefined;
let sceneKind: SurfelScene = "cornell";
let timingText = "Not captured";
let counterText = "Not requested. Read counters explicitly on an ordinary frame.";
const lifetime = new AbortController();
const motion = { camera: false, rigid: false };
const panel = new ExampleDebugPanel({
  title: "Surfel GI V2",
  subtitle: "Native shading / World diffuse GI / Physical sky"
});
const display = panel.group("场景", "示例预设");
panel.bind(display, {
  label: "Scene",
  read: () => sceneKind,
  write: (value) => {
    sceneTask = switchScene(value);
    void sceneTask.catch(fail);
  },
  options: {
    options: {
      "Cornell / interior": "cornell",
      "Room / showcase": "showcase",
      "Thin walls / floors": "thin-geometry"
    }
  }
});
const cameraFolder = panel.folder("Camera / motion", false);
panel.bind(cameraFolder, {
  label: "Auto camera orbit",
  read: () => motion.camera,
  write: (value) => {
    motion.camera = value;
  }
});
panel.bind(panel.group("场景", "对象运动"), {
  label: "Rigid motion",
  read: () => motion.rigid,
  write: (value) => {
    motion.rigid = value;
  }
});
panel.note(
  cameraFolder,
  "Left drag: orbit. Right / Shift drag: pan. Wheel: zoom. WASD / arrows: pan. Dragging or zooming stops auto orbit."
);
panel.metric("Submitted", () => String(pacing?.submittedFrames ?? 0));
panel.metric("Surfel GI", () => (renderer.surfelGiSettings.enabled ? "On" : "Off"));
const diagnostics = panel.folder("GPU diagnostics", false);
const timingOutput = document.createElement("pre");
timingOutput.className = "example-panel-output";
const counterOutput = document.createElement("pre");
counterOutput.className = "example-panel-output";
panel.content(diagnostics, timingOutput);
panel.content(diagnostics, counterOutput);
panel.action(diagnostics, "Capture 24 GPU frames", captureFrames);
panel.action(diagnostics, "Read cache counters / memory", async () => {
  if (!panel.active || !diagnostics.expanded) return;
  const source = content.scene;
  counterText = "Waiting for the next ordinary submitted frame…";
  panel.invalidate();
  const evidence = await renderer.readSurfelGiDiagnostics(source);
  if (disposed || source !== content.scene || panel.disposed) return;
  counterText = JSON.stringify(evidence, null, 2);
  panel.invalidate();
});
panel.note(
  diagnostics,
  "Explicit diagnostics only. WorldRay and radial timing are included in Integrate, not extra additive stages. Counters never schedule work."
);
panel.onRefresh(() => {
  if (!diagnostics.expanded) return;
  if (timingOutput.textContent !== timingText) timingOutput.textContent = timingText;
  if (counterOutput.textContent !== counterText) counterOutput.textContent = counterText;
});
orbit.addEventListener("start", stopCameraMotion);
canvas.addEventListener("pointerdown", () => canvas.focus({ preventScroll: true }), {
  signal: lifetime.signal
});
function stopCameraMotion(): void {
  motion.camera = false;
  panel.invalidate();
}
function resetCamera(): void {
  if (disposed) return;
  stopCameraMotion();
  camera.position.set(0, 2.7, 10.5);
  orbit.target.set(0, 2, 0);
  camera.lookAt(orbit.target);
  orbit.reset();
  if (ready) renderer.invalidateTemporalHistory();
}
async function switchScene(value: SurfelScene): Promise<void> {
  if (busy || !ready || disposed || value === sceneKind) return;
  busy = true;
  panel.setEnabled(false);
  try {
    await renderer.releaseScene(content.scene);
    if (disposed) return;
    content = createSurfelScene(value);
    sceneKind = value;
    sky.setDynamic(false);
    counterText = "Scene changed. Read cache counters again.";
    await loader.prepare(renderer, content.scene);
  } finally {
    busy = false;
    if (!disposed) panel.setEnabled(ready);
    panel.invalidate();
  }
}
function resize(): void {
  if (!ready) return;
  renderer.resize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.update();
  orbit.updateViewportSize();
}
window.addEventListener("resize", resize, { signal: lifetime.signal });
function fail(error: unknown): void {
  loader.fail(error);
  panel.showError(error);
  phase.textContent = error instanceof Error ? error.message : String(error);
  console.error(error);
  ready = false;
  stopHost();
}
function stopHost(): void {
  cancelAnimationFrame(frameId);
  pacing?.dispose();
  completeCapture?.();
  completeCapture = undefined;
  panel.dispose();
  disposeDevTools?.();
  sky.dispose();
  lifetime.abort();
  orbit.removeEventListener("start", stopCameraMotion);
  renderer.onFrameFinished.remove(submitted);
  renderer.onFrameAvailable.remove(wake);
}
async function release(): Promise<void> {
  loader.cancel();
  if (disposed) return;
  disposed = true;
  ready = false;
  stopHost();
  orbit.dispose();
  try {
    await sceneTask;
    await renderer.releaseScene(content.scene);
  } finally {
    renderer.destroy();
  }
}
function captureFrames(): Promise<void> | undefined {
  if (!ready || capturePending) return;
  const runtime = renderer.devtools;
  const capacity = runtime.capacities;
  runtime.startCapture({
    profileId: prepareRendererProfile(runtime, { mode: "capture", timestampEveryAttempts: 1 }),
    limits: {
      maxFrames: 24,
      maxBytes: capacity.budgetBytes,
      maxSpansPerFrame: capacity.spansPerFrame,
      maxMetricSamplesPerFrame: capacity.metricsPerFrame,
      maxJobs: capacity.maxJobs,
      maxTopologyVersions: capacity.maxTopologies,
      prepareTimeoutMs: 120000,
      warmupTimeoutMs: 120000,
      maxRecordDurationMs: 120000,
      drainTimeoutMs: 10000
    }
  });
  runtime.capturePrepared();
  capturePending = true;
  timingText = "Capturing 24 ordinary frames…";
  panel.invalidate();
  return new Promise<void>((resolve) => {
    completeCapture = resolve;
  });
}
async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU unavailable");
  await loader.initialize(renderer, { context });
  if (disposed) {
    renderer.destroy();
    return;
  }
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  renderer.device.addEventListener("uncapturederror", (event) => fail(new Error(event.error.message)), {
    signal: lifetime.signal
  });
  await loader.prepare(renderer, content.scene);
  if (disposed) return;
  ready = true;
  mountLibraryPanel({
    id: "surfel-gi",
    panel,
    renderer: () => renderer,
    scene: () => content.scene,
    camera,
    controls: () => orbit,
    canvas,
    modules: ["vsm", "gi"],
    physicalSky: true,
    resetCamera: resetCamera,
    release: release,
    dynamicSun: sky,
    report: () => ({ frame: renderer.frame_count, gi: renderer.surfelGiSettings }),
    framing: () => framingFromBounds([...content.scene.instances.bounding_box])
  });
  panel.setEnabled(true);
  disposeDevTools = await mountDemoDevTools(renderer);
  if (disposed) {
    disposeDevTools();
    return;
  }
  resize();
  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      animationTime += delta;
      if (motion.camera)
        camera.position.set(Math.cos(animationTime * 0.2) * 12, 6, Math.sin(animationTime * 0.2) * 12);
      if (motion.rigid) content.moving.position.x = -1.25 + Math.sin(animationTime) * 0.5;
      sky.animate(animationTime);
      orbit.update(delta);
    },
    (_now, delta) => {
      const before = renderer.frame_count;
      if (allowPanelFrame(renderer)) renderer.render(content.scene, camera, delta);
      return renderer.frame_count > before;
    }
  );
  pacing.setVisible(document.visibilityState === "visible");
  renderer.onFrameFinished.add(submitted);
  renderer.onFrameAvailable.add(wake);
  phase.textContent = "Sparse world cache / WebGIYA 0cd7f968";
  frameId = requestAnimationFrame(frame);
}
function submitted(): void {
  pacing?.submitted(performance.now());
}
function wake(): void {
  if (ready && !busy && !disposed && document.visibilityState === "visible") {
    try {
      pacing?.ready(performance.now());
    } catch (error) {
      fail(error);
    }
  }
}
function visibilityChanged(): void {
  pacing?.setVisible(document.visibilityState === "visible");
}
document.addEventListener("visibilitychange", visibilityChanged, { signal: lifetime.signal });
function frame(now: number): void {
  if (disposed) return;
  if (ready && !busy) {
    try {
      pacing?.raf(now);
    } catch (error) {
      fail(error);
      return;
    }
    if (
      capturePending &&
      (renderer.devtools.captureState === "finalized" || renderer.devtools.captureState === "partial")
    ) {
      const capture = renderer.devtools.captureDocument();
      const rows = [];
      for (let scope = 229; scope <= 243; scope++) {
        const values: number[] = [];
        for (const frame of capture.frames) {
          const samples = frame.timings.filter((timing) => timing.scopeId === scope);
          if (
            samples.length &&
            samples.every((sample) => sample.status === "available" && sample.durationMs !== null)
          ) {
            values.push(samples.reduce((sum, sample) => sum + sample.durationMs!, 0));
          }
        }
        values.sort((a, b) => a - b);
        const p50 = values[Math.ceil(values.length * 0.5) - 1];
        const p95 = values[Math.ceil(values.length * 0.95) - 1];
        rows.push(
          `${renderer.devtools.catalog.scope(scope)!.name}: ${p50?.toFixed(3) ?? "--"} / ${p95?.toFixed(3) ?? "--"} ms (${values.length}/${capture.frames.length} valid)`
        );
      }
      timingText = renderer.devtools.captureState + " / P50 / P95\n" + rows.join("\n");
      panel.invalidate();
      renderer.devtools.releaseCapture();
      renderer.devtools.setMode("off");
      capturePending = false;
      completeCapture?.();
      completeCapture = undefined;
    } else if (capturePending && renderer.devtools.captureState === null) {
      timingText = "Capture was released through another control. No timing result retained.";
      capturePending = false;
      completeCapture?.();
      completeCapture = undefined;
      panel.invalidate();
    }
  }
  if (ready && !disposed) frameId = requestAnimationFrame(frame);
}
Object.assign(window, {
  surfelGiDemo: {
    renderer,
    report: () => ({
      ready,
      busy,
      disposed,
      frames: renderer.frame_count,
      scene: sceneKind,
      motion: { ...motion, sun: sky.dynamic },
      panel: panel.stats,
      camera: {
        position: [...camera.position],
        target: [...orbit.target],
        matrix: Array.from(camera.worldMatrix)
      },
      lighting: content.scene.physical_environment.snapshot(),
      gi: renderer.surfelGiSettings,
      submission: renderer.frameSubmissionEvidence(),
      error: panel.errorMessage,
      cache: renderer.surfelGiEvidence(content.scene),
      timings: readDevToolsFrames(renderer.devtools).length
    }),
    release
  }
});
window.addEventListener(
  "pagehide",
  () => {
    void release().catch(fail);
  },
  { once: true }
);
void start().catch(fail);
