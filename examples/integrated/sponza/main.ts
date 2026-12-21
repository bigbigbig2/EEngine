import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import {
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  type ExposureDiagnostics
} from "../../../engine/src/index.ts";
import { TransparencyMode } from "../../../engine/src/material/enums.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { readDevToolsFrames, nativeScopeSummary } from "../../../engine/src/devtools/index.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import {
  DEMO_CAPTURE_BUDGET,
  createDevToolsHost,
  demoDiagnosticExperiment,
  mountDemoDevTools
} from "../../shared/devtools-host.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { resolveExampleRendererConfig } from "../../shared/example-config.ts";
import { calendarSunDirection, formatSunDay, formatSunTime } from "../../shared/sun-calendar.ts";
import { SPONZA_RESOURCE_BUDGET, SPONZA_VIEWS } from "./preset.ts";

const query = new URLSearchParams(location.search);
const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const elapsedEl = document.getElementById("elapsed")!;

const scene = new Scene();
const camera = new PerspectiveCamera();
const abort = new AbortController();
const loader = new ExampleLoadingScreen({ name: document.title, mode: "cooked", scene: () => scene });

const started = performance.now();
const phases: { phase: string; atMs: number }[] = [];
const gpuErrors: string[] = [];
const cpu: number[] = [];
const intervals: number[] = [];

let phase = "Initializing WebGPU";
let failure: string | null = null;
let renderer: Renderer | undefined;
let panel: ExampleDebugPanel | undefined;
let controls: FirstPersonControls | undefined;
let pacing: ExampleFramePacing | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let loading: Promise<void> | undefined;
let releasePromise: Promise<void> | undefined;
let disposeDevTools: (() => void) | undefined;
let resizeObserver: ResizeObserver | undefined;
let ready = false;
let fullQualityMs: number | null = null;
let giLiveMs: number | null = null;
let closing = false;
let paused = query.has("paused");
let initialized = false;
let frameId = 0;
let previousSubmit: number | null = null;
let lastSnapshot: ReturnType<typeof liveReport> | undefined;
let teardown: Record<string, unknown> | null = null;
let exposureDiagnostic: ExposureDiagnostics | null = null;
let latestCompletion: Promise<void> = Promise.resolve();
let sourceInfo: Record<string, unknown> | null = null;
let activeView = query.get("view") ?? "atrium";
const pendingFrames = new Set<{ reject: (error: unknown) => void }>();

const sunState = {
  useCalendar: true,
  day: 44,
  time: 13,
  latitude: 35,
  longitude: 0,
  intensity: 2.2,
  skyScale: 3.0,
  manualDirection: [0.39036003, 0.8922514, 0.22306285] as readonly [number, number, number]
};

function setPhase(value: string): void {
  if (closing || phase === value) return;
  phase = value;
  phases.push({ phase, atMs: performance.now() - started });
  phaseEl.textContent = value;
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
    runtime?.materials.filter((material) => material.transparency_mode === TransparencyMode.AlphaTested) ?? [];
  return {
    liveProducts: products.size,
    textureLeaves: leaves.size,
    fullMips: [...leaves].every((texture) => {
      const d = texture.image_source?.directory;
      return !!d && d.schemaVersion === 6 && d.mipCount === Math.floor(Math.log2(Math.max(d.width, d.height))) + 1;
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

function observeQuality(active: Renderer | undefined): void {
  if (!active || fullQualityMs !== null || closing || active.sceneUsesBootstrapShading(scene)) return;
  const evidence = active.graphics.texture_residency_if_created?.evidence();
  const texturesReady =
    evidence !== undefined &&
    (evidence.virtual?.sources ? evidence.virtual.complete && !evidence.virtual.limited : evidence.pendingTextureCount === 0) &&
    !evidence.pendingTextureCount;
  const giEnabled = active.globalIlluminationSettings.enabled;
  const giReady = !giEnabled || active.globalIlluminationEvidence(scene)?.worldReady === true;
  if (giEnabled && giReady && giLiveMs === null) {
    giLiveMs = performance.now() - started;
    setPhase("GI world live");
  }
  if (texturesReady && giReady) {
    fullQualityMs = performance.now() - started;
    setPhase("Current-view texture demand ready / GI live");
  }
}

function liveReport() {
  const active = initialized ? renderer : undefined;
  observeQuality(active);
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
          gi: active.globalIlluminationSettings,
          fsr3: active.fsr3_enabled,
          jitter: active.temporal_jitter_enabled,
          bloom: active.bloom_enabled,
          debug: active.render_debug_view,
          autoExposure: active.autoExposureEnabled,
          fixedExposure: active.fixedExposure
        }
      : null,
    gi: active?.globalIlluminationEvidence(scene) ?? null,
    refinement: active?.sceneRefinementEvidence(scene) ?? null,
    load: {
      fullGeometrySettled: active?.sceneRefinementEvidence(scene)?.phase === "view-settled",
      fullQualityMs,
      giLiveMs
    },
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
      framesPerSecond: intervals.length ? (1000 * intervals.length) / intervals.reduce((s, v) => s + v, 0) : null,
      completeCommandGpuMs: percentile(
        gpu.flatMap((scope) => (scope.commandSpanMs === null ? [] : [scope.commandSpanMs]))
      )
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
  activeView = name;
  if (name === "overview") {
    const framing = cooked?.framing;
    if (!framing) return;
    const c = framing.center;
    const r = framing.radius;
    setCamera([c[0] - r * 1.3, c[1] + r, c[2] + r * 1.5], c);
  } else {
    const view = SPONZA_VIEWS[name as keyof typeof SPONZA_VIEWS];
    if (!view) throw new Error(`Unknown Sponza viewpoint ${name}`);
    setCamera(view.position, view.target);
  }
  panel?.invalidate();
}

function applySun(): void {
  const pos = sunState.useCalendar
    ? calendarSunDirection({
        dayOfYear: sunState.day,
        timeOfDay: sunState.time,
        latitude: sunState.latitude,
        longitude: sunState.longitude
      })
    : null;
  scene.physical_environment.setSun(pos?.direction ?? sunState.manualDirection, [
    1.474 * sunState.intensity,
    1.8504 * sunState.intensity,
    1.91198 * sunState.intensity
  ]);
  scene.physical_environment.setSkyLuminanceScale(sunState.skyScale);
  renderer?.invalidateTemporalHistory();
  resetSamples();
}

function resize(): void {
  if (!initialized || closing || !renderer) return;
  const bounds = canvas.parentElement!.getBoundingClientRect();
  renderer.resize(Math.max(1, Math.round(bounds.width)), Math.max(1, Math.round(bounds.height)));
  camera.aspect = renderer.aspect_ratio;
  camera.update();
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
  pacing?.setPaused(value);
  controls?.stop();
  resetSamples();
}

async function frames(count: number): Promise<void> {
  if (!ready || closing || !renderer || !pacing || !paused || !Number.isSafeInteger(count) || count < 1)
    throw new Error("frames requires a ready paused demo and positive count");
  const active = renderer;
  const target = active.frame_count + count;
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
  loader.fail(error);
  if (closing) return;
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  panel?.showError(failure);
  console.error(error);
  void release().catch(console.error);
}

function release(): Promise<void> {
  return (releasePromise ??= releaseAll());
}

async function releaseAll(): Promise<void> {
  loader.cancel();
  lastSnapshot = liveReport();
  closing = true;
  panel?.dispose();
  panel = undefined;
  ready = false;
  phase = "Releasing";
  phaseEl.textContent = phase;
  cancelAnimationFrame(frameId);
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
    const content = initialized && active ? active.sourcePublicationEvidence() : null;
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
      content: content
        ? {
            contents: content.contents,
            cachedContents: content.cachedContents,
            leases: content.leases,
            sharedGeometryProducts: content.sharedGeometryProducts
          }
        : null,
      textureOwnerZero,
      sceneGi: initialized ? (active?.globalIlluminationEvidence(scene) ?? null) : null
    };
    if (!textureOwnerZero) throw new Error("Sponza texture owner did not retire after release fence");
    if (content && (content.leases !== 0 || content.sharedGeometryProducts !== 0)) {
      throw new Error(`Sponza geometry content did not retire after release fence`);
    }
  } catch (error) {
    releaseError = error;
  } finally {
    await cooked?.dispose();
    cooked = undefined;
    const device = initialized ? active?.device : undefined;
    active?.destroy();
    await Promise.resolve();
    await Promise.resolve();
    const geometryAfterDestroy = device ? geometryProductGpuBudgetEvidence(device) : null;
    if (!releaseError && geometryAfterDestroy && geometryAfterDestroy.totalBytes !== 0) {
      releaseError = new Error(
        `Sponza geometry owner did not retire after device-epoch teardown: ${JSON.stringify(geometryAfterDestroy)}`
      );
    }
    teardown = {
      ...teardown,
      geometryAfterDestroy,
      accountingAfterDestroy: accounting?.snapshot(true) ?? null,
      error: releaseError ? String(releaseError) : null
    };
    initialized = false;
    phase = releaseError ? "Release failed" : "Released";
    phaseEl.textContent = phase;
  }
  if (releaseError) throw releaseError;
}

function wake(): void {
  if (!closing && document.visibilityState === "visible") pacing?.ready(performance.now());
}

function buildPanel(): void {
  panel = new ExampleDebugPanel({
    title: "Sponza · 综合全功能渲染管线",
    subtitle: "Standard · 0.67× Native TSR v2 · VSM / VBAO / GI / Hybrid Reflections"
  });

  const sunFolder = panel.group("环境", "太阳历法与天空", true);
  const sunNote = panel.note(sunFolder, "");
  const syncSunNote = () => {
    const pos = calendarSunDirection({
      dayOfYear: sunState.day,
      timeOfDay: sunState.time,
      latitude: sunState.latitude,
      longitude: sunState.longitude
    });
    sunNote.textContent = `${formatSunDay(sunState.day)} · ${formatSunTime(sunState.time)} · 高度角 ${pos.altitudeDegrees.toFixed(1)}°`;
  };
  syncSunNote();
  panel.bind(sunFolder, {
    label: "启用太阳历法",
    read: () => sunState.useCalendar,
    write: (v) => {
      sunState.useCalendar = v;
      applySun();
    }
  });
  panel.bind(sunFolder, {
    label: "日期（年中第几天）",
    read: () => sunState.day,
    write: (v) => {
      sunState.day = v;
      syncSunNote();
      applySun();
    },
    options: { min: 1, max: 365, step: 1 }
  });
  panel.bind(sunFolder, {
    label: "当地时间（小时）",
    read: () => sunState.time,
    write: (v) => {
      sunState.time = v;
      syncSunNote();
      applySun();
    },
    options: { min: 6, max: 19, step: 0.1 }
  });
  panel.bind(sunFolder, {
    label: "太阳强度",
    read: () => sunState.intensity,
    write: (v) => {
      sunState.intensity = v;
      applySun();
    },
    options: { min: 0, max: 6, step: 0.1 }
  });
  panel.bind(sunFolder, {
    label: "天空亮度倍率",
    read: () => sunState.skyScale,
    write: (v) => {
      sunState.skyScale = v;
      applySun();
    },
    options: { min: 0, max: 8, step: 0.1 }
  });

  mountLibraryPanel({
    id: "sponza",
    panel,
    renderer: () => renderer,
    scene: () => scene,
    camera,
    controls: () => controls,
    canvas,
    modules: ["vsm", "ao", "sssr", "gi"],
    physicalSky: true,
    postProcess: true,
    nativeBaseline: false,
    cameraPresets: {
      label: "机位",
      choices: [
        { value: "atrium", label: "中庭主视角 (Atrium)" },
        { value: "arcade", label: "一层柱廊 (Arcade)" },
        { value: "upper", label: "二层回廊 (Upper)" },
        { value: "overview", label: "全局俯瞰 (Overview)" }
      ],
      read: () => activeView,
      write: (v) => viewpoint(v)
    },
    resetCamera: () => viewpoint("atrium"),
    release,
    report,
    framing: () => cooked?.framing,
    applySunDirection: (direction) => {
      sunState.useCalendar = false;
      sunState.manualDirection = [...direction];
      applySun();
    }
  });

  const diagFolder = panel.group("诊断", "Sponza 流式与性能概览", false);
  const diagNote = panel.note(diagFolder, "等待统计…");
  panel.onRefresh(
    () => {
      if (closing || !renderer) return;
      const s = liveReport();
      const firstFrame = s.refinement?.firstCompletedAtMs;
      elapsedEl.textContent =
        firstFrame == null
          ? `启动 ${Math.round(s.elapsedMs / 1000)} s`
          : `首帧 ${((firstFrame - started) / 1000).toFixed(1)} s`;
      if (s.refinement?.phase === "view-settled") setPhase("当前视角已就绪");
      const mib = (v: number | undefined) => (v === undefined ? "--" : `${(v / 1024 ** 2).toFixed(1)} MiB`);
      diagNote.textContent = [
        `FPS ${s.timing.framesPerSecond?.toFixed(1) ?? "--"} · CPU p50 ${s.timing.renderCallMs?.p50.toFixed(2) ?? "--"} ms`,
        `纹理 ${s.quality.liveProducts} live · 几何 ${mib(s.geometry?.totalBytes)} · 总账 ${mib(s.accounting?.totalBytes)}`,
        `GI ${s.gi?.worldReady ? "live" : "preparing"} · ${mib(s.gi ? s.gi.worldBytes + s.gi.screenBytes : undefined)}`
      ].join("\n");
    },
    { folder: diagFolder, intervalMs: 1000 }
  );
  panel.setEnabled(true);
}

async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("WebGPU is unavailable");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas context unavailable");
  const kernels = await loader.task("environment", "读取并校验本地图像处理内核", () => exampleImageKernels());
  if (closing) return;

  // Pure EEngine `preset: "standard"` defaults (0.67× Native TSR v2 + VSM + VBAO + GI + Hybrid Reflections + AutoExposure).
  const forceFixedCapture = query.has("performanceCapture") && !query.has("exposure");
  renderer = new Renderer(
    resolveExampleRendererConfig(
      {
        preset: "standard",
        ...(forceFixedCapture ? { autoExposure: false, fixedExposure: 5 } : {}),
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
        diagnosticExperiment:
          query.has("nativeCostSlice") || query.has("nativeSurfaceBinTiming") || query.has("nativeVtProbe")
            ? demoDiagnosticExperiment(query)
            : undefined
      },
      query
    )
  );
  await loader.initialize(renderer, { context });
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
  renderer.devtools.setMode("off");
  applySun();

  const infoResponse = await fetch(new URL("./assets/scene-info.json", location.href), { signal: abort.signal });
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
  camera.fovDegrees = 45;
  camera.near = 0.05;
  camera.far = 1000;
  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas.parentElement!);
  resize();
  viewpoint(activeView);
  controls.saveState();

  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      controls?.update(delta);
      camera.update();
    },
    (_now, delta) => {
      if (!renderer || closing) return false;
      const begin = performance.now();
      const before = renderer.frame_count;
      if (allowPanelFrame(renderer)) renderer.render(scene, camera, delta);
      if (renderer.frame_count > before) append(cpu, performance.now() - begin);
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
  disposeDevTools = await mountDemoDevTools(renderer);
  if (closing) {
    disposeDevTools();
    return;
  }
  buildPanel();
  setPhase("Offline scene published / refinement active");
}

Object.assign(window, { sponzaDemo: { report, release, frames, setPaused, setCamera, viewpoint, scene } });
Object.assign(window, {
  rendererDevTools: createDevToolsHost({
    renderer: () => renderer,
    report,
    release,
    observations: () => ({ cpu, intervals }),
    resetSamples,
    setCamera: (position, target, cut) => setCamera(position, target, cut),
    closeView: () => viewpoint("overview")
  })
});
document.addEventListener("visibilitychange", () => {
  pacing?.setVisible(document.visibilityState === "visible");
  resetSamples();
});
window.addEventListener("pagehide", () => {
  void release().catch(console.error);
});

void start().catch((error) => {
  if (!closing) fail(error);
});
