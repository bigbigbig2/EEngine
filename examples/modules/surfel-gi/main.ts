import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  SURFEL_GI_DEBUG_VIEWS,
  SURFEL_GI_PRESETS,
  type SurfelGiDebugView
} from "../../../engine/src/index.ts";
import { createSurfelScene, type SurfelScene } from "./scene.ts";
import { prepareRendererProfile, readDevToolsFrames } from "../../../engine/src/devtools.ts";

const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = get<HTMLCanvasElement>("viewport");
const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 150;
camera.fovDegrees = 52;
camera.position.set(0, 2.7, 10.5);
const orbit = new OrbitControls(camera, canvas);
orbit.target.set(0, 2, 0);
orbit.enableDamping = false;
camera.lookAt({ x: 0, y: 2, z: 0 });
const renderer = new Renderer({
  autoExposure: false,
  fixedExposure: 1,
  enableVsm: true,
  ambientOcclusion: { enabled: false },
  screenSpaceReflections: { enabled: false },
  surfelGi: { ...SURFEL_GI_PRESETS.balanced, diagnostics: true }
});
let content = createSurfelScene("cornell"),
  ready = false,
  disposed = false,
  busy = false;
let previous = performance.now(),
  lastStats = 0,
  animationTime = 0;
let awaitingFrame = false;
let capturePending = false;
const enabled = (id: string) => get<HTMLInputElement>(id).checked;
const number = (id: string) => Number(get<HTMLInputElement>(id).value);
const debug = get<HTMLSelectElement>("debug");
for (const value of SURFEL_GI_DEBUG_VIEWS) debug.add(new Option(value, value));

function settings(): void {
  if (!ready) return;
  renderer.setSurfelGiSettings({
    enabled: enabled("gi"),
    baseSamples: number("samples"),
    guiding: enabled("guiding"),
    guidingStrength: number("strength"),
    radialDepth: enabled("radial"),
    multiBounce: enabled("bounce"),
    environmentScale: number("environment"),
    directScale: number("direct"),
    indirectScale: number("indirect"),
    albedoBoost: number("albedo-boost"),
    debug: debug.value as SurfelGiDebugView
  });
}
for (const id of [
  "gi",
  "samples",
  "guiding",
  "strength",
  "radial",
  "bounce",
  "environment",
  "direct",
  "indirect",
  "albedo-boost",
  "debug"
]) {
  get(id).addEventListener("change", settings);
}
get("scene").addEventListener("change", async () => {
  if (busy) return;
  busy = true;
  try {
    await renderer.releaseScene(content.scene);
    content = createSurfelScene(get<HTMLSelectElement>("scene").value as SurfelScene);
    await renderer.prepare(content.scene);
  } catch (error) {
    fail(error);
  } finally {
    busy = false;
  }
});
function resize(): void {
  if (!ready) return;
  renderer.resize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.update();
  orbit.updateViewportSize();
}
window.addEventListener("resize", resize);
function fail(error: unknown): void {
  get("error").textContent = String(error instanceof Error ? (error.stack ?? error.message) : error);
  console.error(error);
  ready = false;
}
async function release(): Promise<void> {
  if (disposed) return;
  disposed = true;
  ready = false;
  orbit.dispose();
  await renderer.releaseScene(content.scene);
  renderer.destroy();
}
get("release").addEventListener("click", () => void release().catch(fail));
get("capture").addEventListener("click", () => {
  if (!ready || capturePending) return;
  const runtime = renderer.devtools,
    capacity = runtime.capacities;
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
  get("timings").textContent = "Capturing 24 ordinary frames...";
});
async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU unavailable");
  await renderer.initialize({ context });
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  renderer.device.addEventListener("uncapturederror", (event) => fail(new Error(event.error.message)));
  await renderer.prepare(content.scene);
  ready = true;
  resize();
  get("phase").textContent = "Sparse world cache / WebGIYA 0cd7f968";
  requestAnimationFrame(frame);
}
function frame(now: number): void {
  if (disposed) return;
  const delta = Math.min(0.05, (now - previous) / 1000);
  previous = now;
  if (ready && !busy) {
    if (!awaitingFrame) {
      animationTime += delta;
      if (enabled("camera-motion"))
        camera.position.set(Math.cos(animationTime * 0.2) * 12, 6, Math.sin(animationTime * 0.2) * 12);
      if (enabled("rigid-motion")) content.moving.position.x = -1.25 + Math.sin(animationTime) * 0.5;
      if (enabled("dynamic-light")) {
        const azimuth = animationTime * 0.2;
        content.scene.physical_environment.setSun(
          [Math.cos(azimuth) * 0.5, Math.sqrt(0.75), Math.sin(azimuth) * 0.5],
          [1.474, 1.8504, 1.91198]
        );
      }
      orbit.update();
    }
    const before = renderer.frame_count;
    renderer.render(content.scene, camera, delta);
    awaitingFrame = renderer.frame_count === before;
    if (capturePending && renderer.devtools.captureState === "finalized") {
      const capture = renderer.devtools.captureDocument();
      const rows = [];
      for (let scope = 229; scope <= 243; scope++) {
        const values = capture.frames
          .map((frame) =>
            frame.timings
              .filter((timing) => timing.scopeId === scope && timing.status === "available")
              .reduce((total, timing) => total + timing.durationMs!, 0)
          )
          .sort((a, b) => a - b);
        const p50 = values[Math.ceil(values.length * 0.5) - 1],
          p95 = values[Math.ceil(values.length * 0.95) - 1];
        rows.push(
          `${renderer.devtools.catalog.scope(scope)!.name}: ${p50?.toFixed(3)} / ${p95?.toFixed(3)} ms`
        );
      }
      get("timings").textContent = "P50 / P95\n" + rows.join("\n");
      renderer.devtools.releaseCapture();
      renderer.devtools.setMode("off");
      capturePending = false;
    }
    if (now - lastStats > 1500) {
      lastStats = now;
      void renderer
        .readSurfelGiDiagnostics(content.scene)
        .then((value) => {
          const evidence = value as ReturnType<Renderer["surfelGiEvidence"]>;
          get("stats").textContent = JSON.stringify(
            evidence === null
              ? null
              : {
                  views: evidence.views,
                  frames: evidence.frames,
                  memoryBytes: evidence.memoryBytes,
                  memoryScope: evidence.memoryScope,
                  diagnostics: evidence.diagnostics,
                  accountedBytes: evidence.resourceAccounting.totalBytes,
                  accountedPeak: evidence.resourceAccounting.peakBytes
                },
            null,
            2
          );
        })
        .catch(fail);
    }
  }
  requestAnimationFrame(frame);
}
Object.assign(window, {
  surfelGiDemo: {
    renderer,
    report: () => ({
      ready,
      busy,
      disposed,
      frames: renderer.frame_count,
      scene: get<HTMLSelectElement>("scene").value,
      cache: renderer.surfelGiEvidence(content.scene),
      timings: readDevToolsFrames(renderer.devtools).length
    }),
    release
  }
});
void start().catch(fail);
