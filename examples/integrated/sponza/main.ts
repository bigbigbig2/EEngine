import {
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  type ExposureDiagnostics,
  type PhysicalLightingDiagnostic,
  type RenderDebugViewName
} from "../../../engine/src/index.ts";
import { TransparencyMode } from "../../../engine/src/material/enums.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { readDevToolsFrames, nativeScopeSummary } from "../../../engine/src/devtools/index.ts";
import {
  createElement,
  createIcons,
  ChevronRight,
  Download,
  PanelRightClose,
  PanelRightOpen,
  RotateCw,
  Scan,
  Square,
  StepForward
} from "lucide";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { DEMO_CAPTURE_BUDGET, mountDemoDevTools } from "../../shared/devtools-host.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { setupAoControls } from "../../shared/ao-controls.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { setupSssrControls } from "../../shared/sssr-controls.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { setupVsmControls, VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import { calendarSunDirection, formatSunDay, formatSunTime } from "../../shared/sun-calendar.ts";
import { SPONZA_GI, SPONZA_PRESENTATION_EV, SPONZA_RESOURCE_BUDGET, SPONZA_VIEWS } from "./preset.ts";
import "./style.css";

const element = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing Sponza element #${id}`);
  return value as T;
};
const input = (id: string) => element<HTMLInputElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);
const query = new URLSearchParams(location.search);
const canvas = element<HTMLCanvasElement>("viewport");
const scene = new Scene();
const camera = new PerspectiveCamera();
const abort = new AbortController();
const started = performance.now();
const phases: { phase: string; atMs: number }[] = [];
const gpuErrors: string[] = [];
const cpu: number[] = [];
const intervals: number[] = [];
let phase = "Initializing WebGPU";
let failure: string | null = null;
let renderer: Renderer | undefined;
let controls: FirstPersonControls | undefined;
let pacing: ExampleFramePacing | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let loading: Promise<void> | undefined;
let releasePromise: Promise<void> | undefined;
let disposeDevTools: (() => void) | undefined;
let resizeObserver: ResizeObserver | undefined;
let ready = false;
let closing = false;
let paused = query.has("paused");
let initialized = false;
let frameId = 0;
let refreshId = 0;
let previousSubmit: number | null = null;
let lastSnapshot: ReturnType<typeof liveReport> | undefined;
let teardown: Record<string, unknown> | null = null;
let exposureDiagnostic: ExposureDiagnostics | null = null;
let latestCompletion: Promise<void> = Promise.resolve();
let sourceInfo: Record<string, unknown> | null = null;
const pendingFrames = new Set<{ reject: (error: unknown) => void }>();
const fixedExposure = Number(query.get("fixedExposure") ?? 5);
const autoExposure = query.get("exposure") === "auto";
const exposure = {
  lowPercentile: Number(query.get("exposureLow") ?? 0.6),
  highPercentile: Number(query.get("exposureHigh") ?? 0.95),
  highlightHeadroom: Number(query.get("exposureHeadroom") ?? 2)
};

function setPhase(value: string): void {
  if (closing || phase === value) return;
  phase = value;
  phases.push({ phase, atMs: performance.now() - started });
  element("phase").textContent = value;
}
function append(values: number[], value: number): void {
  values.push(value);
  if (values.length > 600) values.shift();
}
function percentile(values: readonly number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1]!,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!
  };
}
function resetSamples(): void {
  cpu.length = 0;
  intervals.length = 0;
  previousSubmit = null;
}
function quality() {
  const runtime = initialized ? renderer?.graphics.render_world.runtime(scene) : undefined;
  const leaves = new Set(
    runtime?.appearancePrograms.flatMap((program) =>
      program.samples.map((sample) => sample.binding.texture)
    ) ?? []
  );
  const products = new Set([...leaves].map((texture) => texture.image_source?.identity));
  const masks =
    runtime?.materials.filter((material) => material.transparency_mode === TransparencyMode.AlphaTested) ??
    [];
  return {
    liveProducts: products.size,
    textureLeaves: leaves.size,
    fullMips: [...leaves].every((texture) => {
      const d = texture.image_source?.directory;
      return (
        !!d && d.schemaVersion === 5 && d.mipCount === Math.floor(Math.log2(Math.max(d.width, d.height))) + 1
      );
    }),
    maskMaterials: masks.length,
    exactMasks: masks.every((material) =>
      material.texture_albedo?.image_source?.directory.planes.some(
        (plane) => plane.semantic === "exact-r" && plane.target === "r8" && plane.mode === "resident"
      )
    ),
    materialOverrides: false,
    qualitySearchPassed: false
  };
}
function liveReport() {
  const active = initialized ? renderer : undefined;
  // Async preparation creates deferred attempts too; inspect the bounded store
  // before filtering, rather than let the last 32 empty attempts hide submits.
  const capturedFrames = active ? readDevToolsFrames(active.devtools) : [];
  const gpu = active
    ? capturedFrames
        .map((frame) => nativeScopeSummary(active.devtools, frame))
        .filter((scope) => scope.commandSpanMs !== null)
    : [];
  return {
    schema: "sponza-integrated-v1",
    ready,
    closing,
    paused,
    phase,
    failure,
    frame: active?.frame_count ?? 0,
    elapsedMs: performance.now() - started,
    phases: [...phases],
    source: sourceInfo,
    asset: cooked?.manifest.source ?? null,
    initialization: cooked?.initialization ?? null,
    quality: quality(),
    gpuErrors: [...gpuErrors],
    camera: { position: [camera.position.x, camera.position.y, camera.position.z], fov: camera.fovDegrees },
    viewport: {
      width: active?.resolutionEvidence().output[0] ?? 0,
      height: active?.resolutionEvidence().output[1] ?? 0,
      scale: active?.internal_resolution_scale ?? 1
    },
    effects: active
      ? {
          vsm: active.shadowVisibilityEnabled,
          vsmSettings: active.vsmSettings,
          ao: active.ambientOcclusionSettings,
          ssr: active.screenSpaceReflectionsSettings,
          gi: active.surfelGiSettings,
          fsr3: active.fsr3_enabled,
          jitter: active.temporal_jitter_enabled,
          bloom: active.bloom_enabled,
          debug: active.render_debug_view,
          autoExposure,
          fixedExposure,
          presentationEv: Number(input("display-exposure").value)
        }
      : null,
    surfelGi: active?.surfelGiEvidence(scene) ?? null,
    refinement: active?.sceneRefinementEvidence(scene) ?? null,
    texture: active?.graphics.texture_residency_if_created?.evidence() ?? null,
    geometry: active ? geometryProductGpuBudgetEvidence(active.device) : null,
    streaming: active?.geometryStreamingEvidence(scene) ?? null,
    memory: active?.memoryEvidence() ?? null,
    accounting: active?.graphics.resource_accounting.snapshot(true) ?? null,
    submission: active?.frameSubmissionEvidence() ?? null,
    profiling: {
      mode: active?.devtools.mode,
      diagnosticFailure: active?.devtoolsFailure,
      frames: capturedFrames
        .filter((frame) => frame.timings.length > 0)
        .slice(-4)
        .map((frame) => ({
          incomplete: frame.incompleteReasons,
          timings: frame.timings.map((timing) => ({
            scope: timing.scopeId,
            status: timing.status,
            reason: timing.reason,
            durationMs: timing.durationMs
          }))
        }))
    },
    timing: {
      renderCallMs: percentile(cpu),
      submissionIntervalMs: percentile(intervals),
      completeCommandGpuMs: percentile(
        gpu.flatMap((scope) => (scope.commandSpanMs === null ? [] : [scope.commandSpanMs]))
      ),
      note: "CPU render() calls exclude async resumes. GPU uses the complete command span, including Surfel GI/query loops and copies; serial samples are not wall FPS."
    },
    budget: SPONZA_RESOURCE_BUDGET,
    exposureDiagnostic
  };
}
function report() {
  return closing
    ? { ...lastSnapshot, closing, ready: false, phase, failure, gpuErrors: [...gpuErrors], teardown }
    : liveReport();
}
const vsmControls = setupVsmControls(() => renderer, resetSamples);
const aoControls = setupAoControls(
  () => renderer,
  resetSamples,
  (view) => {
    select("debug-view").value = view;
    sssrControls.refresh();
  }
);
const sssrControls = setupSssrControls(() => renderer, resetSamples);

function setCamera(position: readonly number[], target: readonly number[], cut = true): void {
  controls?.stop();
  camera.position.set(position[0]!, position[1]!, position[2]!);
  camera.lookAt({ x: target[0]!, y: target[1]!, z: target[2]! });
  controls?.setOrientation();
  camera.update();
  if (cut) renderer?.invalidateTemporalHistory();
  resetSamples();
}
function viewpoint(name: string): void {
  if (name === "overview") {
    const framing = cooked?.framing;
    if (!framing) return;
    const c = framing.center,
      r = framing.radius;
    setCamera([c[0] - r * 1.3, c[1] + r, c[2] + r * 1.5], c);
  } else {
    const view = SPONZA_VIEWS[name as keyof typeof SPONZA_VIEWS];
    if (!view) throw new Error(`Unknown Sponza viewpoint ${name}`);
    setCamera(view.position, view.target);
  }
}
function resize(): void {
  if (!initialized || closing || !renderer) return;
  const bounds = canvas.parentElement!.getBoundingClientRect();
  renderer.resize(Math.max(1, Math.round(bounds.width)), Math.max(1, Math.round(bounds.height)));
  camera.aspect = renderer.aspect_ratio;
  camera.update();
}
function syncEffects(): void {
  for (const id of ["gi", "vsm", "xegtao", "ssr", "bloom", "fsr3"]) {
    const target = input(id).getAttribute("aria-controls");
    if (target) element(target).hidden = !input(id).checked;
  }
  if (!renderer) return;
  renderer.shadowVisibilityEnabled = input("vsm").checked;
  renderer.setAmbientOcclusionSettings({ enabled: input("xegtao").checked });
  renderer.setScreenSpaceReflectionsSettings({ enabled: input("ssr").checked });
  renderer.setSurfelGiSettings({
    enabled: input("gi").checked,
    multiBounce: input("gi-multi-bounce").checked,
    debug: select("gi-debug").value as typeof SPONZA_GI.debug
  });
  renderer.bloom_enabled = input("bloom").checked;
  renderer.fsr3_enabled = input("fsr3").checked;
  if (!renderer.fsr3_enabled) {
    input("jitter").checked = false;
    input("render-scale").value = "1";
  }
  renderer.internal_resolution_scale = Number(input("render-scale").value);
  renderer.temporal_jitter_enabled = input("jitter").checked;
  renderer.packed_visibility_hzb_enabled = input("hzb").checked;
  renderer.packed_visibility_cone_enabled = input("cone").checked;
  element("render-scale-value").textContent = `${Math.round(renderer.internal_resolution_scale * 100)}%`;
  aoControls.refresh();
  sssrControls.refresh();
  resetSamples();
}
function syncPresentationExposure(): void {
  const ev = Number(input("display-exposure").value);
  renderer?.setPresentationExposure(2 ** ev);
  element("display-exposure-value").textContent = `${ev >= 0 ? "+" : ""}${ev.toFixed(2)} EV`;
}

function compareGi(mode: "all" | "direct-only" | "irradiance"): void {
  input("gi").checked = true;
  select("debug-view").value = "none";
  if (renderer) renderer.render_debug_view = "none";
  select("gi-debug").value = mode === "irradiance" ? "irradiance" : "off";
  select("lighting-contribution").value = mode === "direct-only" ? "direct-only" : "all";
  syncEffects();
  applySun();
}
function applySun(): void {
  const position = input("sun-calendar").checked
    ? calendarSunDirection({
        dayOfYear: Number(input("sun-day").value),
        timeOfDay: Number(input("sun-time").value),
        latitude: Number(input("sun-latitude").value),
        longitude: Number(input("sun-longitude").value)
      })
    : null;
  const intensity = Number(input("sun").value);
  scene.physical_environment.setSun(position?.direction ?? [0.39036003, 0.8922514, 0.22306285], [
    1.474 * intensity,
    1.8504 * intensity,
    1.91198 * intensity
  ]);
  scene.physical_environment.setSkyLuminanceScale(Number(input("sky").value));
  scene.physical_environment.setLightingDiagnostic(
    select("lighting-contribution").value as PhysicalLightingDiagnostic,
    input("aerial-perspective").checked
  );
  element("sun-calendar-parameters").hidden = !input("sun-calendar").checked;
  element("sun-day-value").textContent = formatSunDay(Number(input("sun-day").value));
  element("sun-time-value").textContent = formatSunTime(Number(input("sun-time").value));
  element("sun-altitude-value").textContent = position ? `${position.altitudeDegrees.toFixed(1)} deg` : "--";
  for (const id of ["sun", "sky"]) element(`${id}-value`).textContent = Number(input(id).value).toFixed(2);
  renderer?.invalidateTemporalHistory();
  resetSamples();
}
function restore(integrated: boolean): void {
  for (const id of [
    "vsm",
    "xegtao",
    "ssr",
    "fsr3",
    "jitter",
    "hzb",
    "cone",
    "sun-calendar",
    "aerial-perspective"
  ])
    input(id).checked = true;
  input("gi").checked = integrated;
  input("gi-multi-bounce").checked = SPONZA_GI.multiBounce;
  input("bloom").checked = false;
  input("render-scale").value = "1";
  select("gi-debug").value = SPONZA_GI.debug;
  select("debug-view").value = "none";
  select("lighting-contribution").value = "all";
  for (const [id, value] of [
    ["sun", 2.2],
    ["sky", 3],
    ["sun-day", 44],
    ["sun-time", 13],
    ["sun-latitude", 35],
    ["sun-longitude", 0],
    ["sse", 4]
  ] as const)
    input(id).value = String(value);
  renderer?.setSurfelGiSettings({ ...SPONZA_GI, enabled: integrated });
  input("display-exposure").value = String(integrated ? SPONZA_PRESENTATION_EV : 0);
  syncPresentationExposure();
  element("ao-reset").click();
  element("ssr-reset").click();
  element("vsm-reset").click();
  if (renderer) {
    renderer.render_debug_view = "none";
    renderer.packed_visibility_sse_threshold = 4;
  }
  syncEffects();
  applySun();
}
function submitted(): void {
  if (closing || !renderer) return;
  const now = performance.now();
  pacing?.submitted(now);
  if (!paused && previousSubmit !== null) append(intervals, now - previousSubmit);
  previousSubmit = now;
  latestCompletion = renderer.device.queue.onSubmittedWorkDone();
  void latestCompletion.catch(fail);
}
function setPaused(value: boolean): void {
  paused = value;
  input("pause").checked = value;
  element<HTMLButtonElement>("step").disabled = !value;
  pacing?.setPaused(value);
  controls?.stop();
  resetSamples();
}
async function frames(count: number): Promise<void> {
  if (!ready || closing || !renderer || !pacing || !paused || !Number.isSafeInteger(count) || count < 1)
    throw new Error("frames requires a ready paused demo and positive count");
  const active = renderer,
    target = active.frame_count + count;
  await new Promise<void>((accept, reject) => {
    const waiter = { reject };
    pendingFrames.add(waiter);
    const cleanup = () => {
      clearTimeout(timeout);
      active.onFrameFinished.remove(check);
      pendingFrames.delete(waiter);
    };
    waiter.reject = (error) => {
      cleanup();
      reject(error);
    };
    const check = () => {
      if (active.frame_count >= target) {
        cleanup();
        accept();
      }
    };
    const timeout = setTimeout(
      () => waiter.reject(new Error(`Sponza frames timed out at ${active.frame_count}/${target}`)),
      300000
    );
    active.onFrameFinished.add(check);
    for (let n = 0; n < count; n++) pacing!.step();
  });
  await latestCompletion;
}
function fail(error: unknown): void {
  if (closing) return;
  failure =
    error instanceof Error
      ? (error.stack ?? error.message)
      : error && typeof error === "object" && "message" in error
        ? String(error.message)
        : String(error);
  element("error").textContent = failure;
  console.error(error);
  void release().catch((cleanupError) => {
    element("error").textContent += `\nRelease: ${String(cleanupError)}`;
  });
}
function release(): Promise<void> {
  return (releasePromise ??= releaseAll());
}
async function releaseAll(): Promise<void> {
  lastSnapshot = liveReport();
  closing = true;
  ready = false;
  phase = "Releasing";
  element("phase").textContent = phase;
  cancelAnimationFrame(frameId);
  clearInterval(refreshId);
  resizeObserver?.disconnect();
  pacing?.dispose();
  controls?.dispose();
  disposeDevTools?.();
  const active = renderer;
  active?.onFrameAvailable.remove(wake);
  active?.onFrameFinished.remove(submitted);
  for (const waiter of [...pendingFrames]) waiter.reject(new Error("Sponza released"));
  abort.abort(new Error("Sponza released"));
  const textureOwner = initialized ? active?.graphics.texture_residency_if_created : undefined;
  const accounting = initialized ? active?.graphics.resource_accounting : undefined;
  let releaseError: unknown;
  try {
    if (active && initialized && !active.deviceLost) {
      await active.releaseScene(scene);
      await active.device.queue.onSubmittedWorkDone();
    } else {
      active?.destroy();
    }
    if (loading) {
      try {
        await loading;
      } catch (error) {
        if (error !== abort.signal.reason && !(error instanceof DOMException && error.name === "AbortError"))
          throw error;
        teardown = { cancelledLoad: String(error) };
      }
    }
    await cooked?.dispose();
    cooked = undefined;
    const texture = textureOwner?.evidence() ?? null;
    const geometry = initialized && active ? geometryProductGpuBudgetEvidence(active.device) : null;
    const textureOwnerZero =
      !texture ||
      (texture.allocatedBytes === 0 &&
        texture.residentTextureCount === 0 &&
        texture.retiringTextureCount === 0 &&
        texture.pendingTextureCount === 0 &&
        (!texture.virtual ||
          (texture.virtual.sources === 0 &&
            texture.virtual.resident === 0 &&
            texture.virtual.stagingBytes === 0)));
    teardown = {
      ...teardown,
      texture,
      geometry,
      textureOwnerZero,
      sceneGi: initialized ? (active?.surfelGiEvidence(scene) ?? null) : null
    };
    if (!textureOwnerZero) throw new Error("Sponza texture owner did not retire after release fence");
    if (geometry && geometry.totalBytes !== 0)
      throw new Error("Sponza geometry owner did not retire after release fence");
  } catch (error) {
    releaseError = error;
  } finally {
    await cooked?.dispose();
    cooked = undefined;
    active?.destroy();
    await Promise.resolve();
    await Promise.resolve();
    teardown = {
      ...teardown,
      accountingAfterDestroy: accounting?.snapshot(true) ?? null,
      error: releaseError ? String(releaseError) : null
    };
    initialized = false;
    phase = releaseError ? "Release failed" : "Released";
    element("phase").textContent = phase;
  }
  if (releaseError) throw releaseError;
}
function wake(): void {
  if (!closing && document.visibilityState === "visible") pacing?.ready(performance.now());
}
async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("WebGPU is unavailable");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas context unavailable");
  const kernels = await exampleImageKernels();
  if (closing) return;
  renderer = new Renderer({
    geometryProducts: {
      metadataBytes: SPONZA_RESOURCE_BUDGET.metadataBytes,
      residency: {
        requestedProfile: "HighEnd",
        configuredCapacityBytes: SPONZA_RESOURCE_BUDGET.geometryCapacityBytes,
        configuredBankBytes: SPONZA_RESOURCE_BUDGET.geometryCapacityBytes / 4
      }
    },
    imageTextureKernels: kernels,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    devtoolsBudget: DEMO_CAPTURE_BUDGET,
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: AO_DEMO_PRESET,
    screenSpaceReflections: SSSR_KITCHEN_PRESET,
    surfelGi: SPONZA_GI,
    autoExposure,
    fixedExposure,
    exposure,
    renderScale: 1
  });
  await renderer.initialize({ context });
  if (closing) {
    renderer.destroy();
    return;
  }
  initialized = true;
  renderer.device.addEventListener("uncapturederror", (event) => {
    gpuErrors.push(event.error.message);
    fail(event.error);
  });
  void renderer.device.lost.then((info) => {
    if (!closing) fail(new Error(`Device lost: ${info.reason}: ${info.message}`));
  });
  renderer.setVsmSettings(VSM_DEMO_PRESET);
  renderer.devtools.setMode("off");
  syncEffects();
  syncPresentationExposure();
  aoControls.apply();
  sssrControls.apply();
  vsmControls.sync();
  applySun();
  const infoResponse = await fetch(new URL("./assets/scene-info.json", location.href), {
    signal: abort.signal
  });
  if (!infoResponse.ok) throw new Error(`Scene info: HTTP ${infoResponse.status}`);
  sourceInfo = await infoResponse.json();
  loading = loadCookedScene(
    renderer,
    scene,
    new URL("./assets/cooked/", location.href).href,
    abort.signal,
    setPhase,
    SPONZA_RESOURCE_BUDGET.geometryCapacityBytes
  ).then((value) => {
    if (closing) {
      value.dispose();
      return;
    }
    cooked = value;
  });
  await loading;
  if (closing) return;
  controls = new FirstPersonControls(camera, canvas);
  controls.movementSpeed = 3;
  controls.lookSpeed = 0.15;
  controls.dampingFactor = 0.35;
  controls.enableSpeedWheel = true;
  camera.fovDegrees = 60;
  camera.near = 0.05;
  camera.far = 1000;
  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas.parentElement!);
  resize();
  viewpoint("atrium");
  controls.saveState();
  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      controls?.update(delta);
      camera.update();
    },
    (_now, delta) => {
      if (!renderer || closing) return false;
      const begin = performance.now(),
        before = renderer.frame_count;
      renderer.render(scene, camera, delta);
      append(cpu, performance.now() - begin);
      if (renderer.deviceLost) throw new Error("WebGPU device lost");
      return renderer.frame_count > before;
    }
  );
  pacing.setPaused(paused);
  pacing.setVisible(document.visibilityState === "visible");
  renderer.onFrameFinished.add(submitted);
  renderer.onFrameAvailable.add(wake);
  const animate = () => {
    if (closing) return;
    try {
      pacing!.raf(performance.now());
    } catch (error) {
      fail(error);
    }
    if (!closing) frameId = requestAnimationFrame(animate);
  };
  ready = true;
  frameId = requestAnimationFrame(animate);
  refreshId = window.setInterval(refresh, 1000);
  disposeDevTools = await mountDemoDevTools(renderer);
  if (closing) {
    disposeDevTools();
    return;
  }
  setPhase("Offline scene published / refinement active");
  refresh();
}

const cells = new Map<string, HTMLElement>();
for (const [container, names] of [
  ["vsm-state", ["shadow", "pages", "misses", "rasterFailures"]],
  ["render-state", ["effects", "frame", "viewport", "refinement", "giBytes"]],
  ["metrics", ["triangles", "materials", "images", "textures", "geometry", "memory", "cpu", "gpu"]],
  ["scope", ["asset", "runtime", "license", "limitations"]]
] as const) {
  for (const name of names) {
    const dt = document.createElement("dt"),
      dd = document.createElement("dd");
    dt.textContent = name;
    dd.textContent = "--";
    element(container).append(dt, dd);
    cells.set(`${container}/${name}`, dd);
  }
}
function refresh(): void {
  if (closing) return;
  const s = liveReport(),
    r = renderer;
  if (s.refinement?.phase === "view-settled") setPhase("当前视角已就绪 · GI 持续更新");
  else if (ready && s.frame === 0) setPhase("正在准备 GI / 阴影渲染管线");
  else if (ready) setPhase("场景已显示 · 纹理与几何细化中");
  const mib = (value: number | undefined) =>
    value === undefined ? "--" : `${(value / 1024 ** 2).toFixed(1)} MiB`;
  const fmt = (value: { p50: number; p95: number } | null) =>
    value ? `${value.p50.toFixed(2)} / ${value.p95.toFixed(2)} ms` : "--";
  const shadow = s.streaming?.publication.shadowStatus;
  const values: Record<string, string> = {
    "vsm-state/shadow": s.streaming?.publication.shadowValid
      ? "valid"
      : s.streaming?.publication.shadowLimited
        ? "limited"
        : "refining",
    "vsm-state/pages": String(shadow?.pendingPages ?? 0),
    "vsm-state/misses": String(shadow?.allocationMisses ?? 0),
    "vsm-state/rasterFailures": String(shadow?.rasterFailure ?? 0),
    "render-state/effects": "VSM / XeGTAO / SSSR / Surfel GI / FSR3 (see switches)",
    "render-state/frame": String(s.frame),
    "render-state/viewport": `${s.viewport.width} x ${s.viewport.height}`,
    "render-state/refinement": s.refinement?.phase ?? "preparing",
    "render-state/giBytes": mib(s.surfelGi?.memoryBytes),
    "metrics/triangles": String(s.asset?.triangles ?? "--"),
    "metrics/materials": String(s.asset?.materials ?? "--"),
    "metrics/images": String(s.asset?.images ?? "--"),
    "metrics/textures": `${s.quality.liveProducts} live / full mips ${s.quality.fullMips}`,
    "metrics/geometry": mib(s.geometry?.totalBytes),
    "metrics/memory": mib(s.accounting?.totalBytes),
    "metrics/cpu": fmt(s.timing.renderCallMs),
    "metrics/gpu": fmt(s.timing.completeCommandGpuMs),
    "scope/asset": "Pinned Khronos Sponza; all original primitives and materials",
    "scope/runtime": "Offline AVIF/exact products; runtime BC7/BC5/BC4 + VT",
    "scope/license": "CryEngine asset terms / Spark explicit local evaluation rights",
    "scope/limitations":
      "Surfel GI bias/noise/convergence; no local shadows or full BLEND; no formal FPS claim"
  };
  for (const [key, value] of Object.entries(values)) cells.get(key)!.textContent = value;
  const firstFrame = s.refinement?.firstCompletedAtMs;
  element("elapsed").textContent =
    firstFrame == null
      ? `启动 ${Math.round(s.elapsedMs / 1000)} s`
      : `首帧 ${((firstFrame - started) / 1000).toFixed(1)} s`;
  element("quick-fps").textContent = s.timing.submissionIntervalMs
    ? (1000 / s.timing.submissionIntervalMs.p50).toFixed(1)
    : "--";
  element("quick-cpu").textContent = s.timing.renderCallMs?.p50.toFixed(2) ?? "--";
  element("quick-gpu").textContent = s.timing.completeCommandGpuMs?.p50.toFixed(2) ?? "--";
  element("gi-state").textContent =
    `${r?.surfelGiSettings.enabled ? "Surfel GI on" : "Surfel GI off"} / ${s.surfelGi?.frames[0] ?? 0} frames / ${mib(s.surfelGi?.memoryBytes)}`;
  element("fsr3-generation").textContent = String(r?.temporalHistoryEvidence().fsr3Generation ?? 0);
  aoControls.refresh();
  sssrControls.refresh();
}

createIcons({ icons: { Download, PanelRightClose, RotateCw, Scan, Square, StepForward } });
for (const summary of document.querySelectorAll("summary"))
  summary.append(createElement(ChevronRight, { "aria-hidden": "true" }));
element("panel-toggle").addEventListener("click", () => {
  const collapsed = element("debug-panel").classList.toggle("collapsed");
  element("panel-body").hidden = collapsed;
  element("panel-toggle").setAttribute("aria-expanded", String(!collapsed));
  element("panel-toggle").replaceChildren(createElement(collapsed ? PanelRightOpen : PanelRightClose));
});
for (const event of ["keydown", "keyup", "wheel"])
  element("debug-panel").addEventListener(event, (e) => e.stopPropagation());
for (const id of [
  "gi",
  "gi-multi-bounce",
  "gi-debug",
  "vsm",
  "xegtao",
  "ssr",
  "bloom",
  "fsr3",
  "jitter",
  "hzb",
  "cone",
  "render-scale"
])
  element(id).addEventListener("change", syncEffects);
for (const id of [
  "sun-calendar",
  "sun-day",
  "sun-time",
  "sun-latitude",
  "sun-longitude",
  "sun",
  "sky",
  "aerial-perspective",
  "lighting-contribution"
])
  element(id).addEventListener("change", () => {
    try {
      applySun();
    } catch (error) {
      element("error").textContent = String(error);
    }
  });
element("restore-bistro").addEventListener("click", () => restore(false));
element("restore-integrated").addEventListener("click", () => restore(true));
element("gi-compare-final").addEventListener("click", () => compareGi("all"));
element("gi-compare-direct").addEventListener("click", () => compareGi("direct-only"));
element("gi-compare-indirect").addEventListener("click", () => compareGi("irradiance"));
input("display-exposure").value = String(SPONZA_PRESENTATION_EV);
input("display-exposure").addEventListener("input", syncPresentationExposure);
syncPresentationExposure();
element("viewpoint").addEventListener("change", () => viewpoint(select("viewpoint").value));
element("frame-scene").addEventListener("click", () => {
  select("viewpoint").value = "overview";
  viewpoint("overview");
});
element("debug-view").addEventListener("change", () => {
  if (renderer) renderer.render_debug_view = select("debug-view").value as RenderDebugViewName;
});
for (const [id, apply] of [
  [
    "move-speed",
    (value: number) => {
      if (controls) controls.movementSpeed = value;
    }
  ],
  [
    "look-speed",
    (value: number) => {
      if (controls) controls.lookSpeed = value;
    }
  ],
  [
    "damping-factor",
    (value: number) => {
      if (controls) controls.dampingFactor = value;
    }
  ],
  [
    "fov",
    (value: number) => {
      camera.fovDegrees = value;
      camera.update();
      renderer?.invalidateTemporalHistory();
    }
  ]
] as const)
  element(id).addEventListener("input", () => {
    const v = Number(input(id).value);
    apply(v);
    element(`${id}-value`).textContent = String(v);
  });
element("sse").addEventListener("change", () => {
  if (renderer && input("sse").reportValidity())
    renderer.packed_visibility_sse_threshold = Number(input("sse").value);
});
element("auto-forward").addEventListener("change", () => {
  if (controls) controls.autoForward = input("auto-forward").checked;
});
element("pause").addEventListener("change", () => setPaused(input("pause").checked));
element("step").addEventListener("click", () => pacing?.step());
document.addEventListener("visibilitychange", () => {
  pacing?.setVisible(document.visibilityState === "visible");
  resetSamples();
});
input("pause").checked = paused;
element<HTMLButtonElement>("step").disabled = !paused;
element("profile").addEventListener("change", () => {
  if (!renderer) return;
  // Reserve the complete interval before potentially saturating native scopes.
  const id = "sponza-complete-command";
  if (!renderer.devtools.profile(id)) {
    renderer.devtools.registerProfile(
      {
        id,
        mode: "live",
        groups: ["command-span"],
        timestampScopes: renderer.devtools.catalog.scopes
          .filter(
            (scope) =>
              scope.domain === "gpu" &&
              scope.id >= 100 &&
              !scope.owner.startsWith("Scgi") &&
              !scope.owner.startsWith("GeometryQuery")
          )
          .map((scope) => scope.id),
        timestampEveryAttempts: 1,
        maxGpuIntervals: 384,
        maxReadbackBytesPerSample: 384 * 16,
        experimentId: null
      },
      []
    );
  }
  renderer.devtools.selectProfile(id);
  renderer.devtools.setMode(input("profile").checked ? "live" : "off");
  resetSamples();
});
select("exposure-mode").value = autoExposure ? "auto" : "fixed";
input("fixed-exposure").value = String(fixedExposure);
for (const [id, value] of [
  ["exposure-low", exposure.lowPercentile * 100],
  ["exposure-high", exposure.highPercentile * 100],
  ["exposure-headroom", exposure.highlightHeadroom]
] as const)
  input(id).value = String(value);
const syncExposure = () => {
  element("fixed-exposure-control").hidden = select("exposure-mode").value !== "fixed";
};
element("exposure-mode").addEventListener("change", syncExposure);
syncExposure();
element("apply-exposure").addEventListener("click", () => {
  if (
    !["fixed-exposure", "exposure-low", "exposure-high", "exposure-headroom"].every((id) =>
      input(id).reportValidity()
    )
  )
    return;
  if (Number(input("exposure-low").value) >= Number(input("exposure-high").value)) {
    element("error").textContent = "Exposure low percentile must be below high percentile";
    return;
  }
  const url = new URL(location.href);
  for (const [key, value] of [
    ["exposure", select("exposure-mode").value],
    ["fixedExposure", input("fixed-exposure").value],
    ["exposureLow", Number(input("exposure-low").value) / 100],
    ["exposureHigh", Number(input("exposure-high").value) / 100],
    ["exposureHeadroom", input("exposure-headroom").value]
  ] as const)
    url.searchParams.set(key, String(value));
  void release()
    .then(() => location.assign(url.href))
    .catch(failCleanup);
});
element("read-exposure").addEventListener("click", () => {
  if (!renderer || closing) return;
  void renderer
    .readExposureDiagnostics()
    .then((sample) => {
      if (!closing) {
        exposureDiagnostic = sample;
        element("exposure-diagnostic").textContent = JSON.stringify(sample);
      }
    })
    .catch(failCleanup);
});
element("reset-exposure").addEventListener("click", () => {
  renderer?.resetExposure();
  exposureDiagnostic = null;
  element("exposure-diagnostic").textContent = "Exposure reset";
});
function failCleanup(error: unknown): void {
  element("error").textContent += `\n${String(error)}`;
  console.error(error);
}
element("release").addEventListener("click", () => {
  void release().catch(failCleanup);
});
element("reload").addEventListener("click", () => {
  void release()
    .then(() => location.reload())
    .catch(failCleanup);
});
element("export").addEventListener("click", () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" })
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "sponza-integrated.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
Object.assign(window, { sponzaDemo: { report, release, frames, setPaused, setCamera, viewpoint } });
window.addEventListener("pagehide", () => {
  void release().catch(failCleanup);
});
input("gi").checked = SPONZA_GI.enabled;
input("gi-multi-bounce").checked = SPONZA_GI.multiBounce;
select("gi-debug").value = SPONZA_GI.debug;
void start().catch((error) => {
  if (!closing) fail(error);
});
