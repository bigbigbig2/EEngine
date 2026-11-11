import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  VSM_DEFAULT_SETTINGS,
  type VsmSettings
} from "../../../engine/src/index.ts";
import { type CaptureDocument } from "../../../engine/src/devtools.ts";
import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { createDevToolsHost, DEMO_CAPTURE_BUDGET } from "../../shared/devtools-host.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import {
  MESA_CAMERA,
  MESA_RENDER_SETTINGS,
  GROUND_SCENE_DEFAULTS,
  SKY_SCENE_DEFAULTS,
  SUN_IRRADIANCE
} from "../../shared/mesa-scene.ts";
import { createVsmScene, VSM_SUITES, type VsmSuite, type CasterCount } from "./scene.ts";
import { compareMeasurements, distribution, signature, summarizeCapture } from "./measurement.ts";

type Profile = "parity" | "isolated";
type CameraPreset = "hero" | "close-up" | "overhead" | "wide";
type Motion = "static" | "caster" | "orbit" | "dolly";
const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phase = document.getElementById("phase")!;
const loading = document.getElementById("loading")!;
const elapsed = document.getElementById("elapsed")!;
const query = new URLSearchParams(location.search);
let suite: VsmSuite = (query.get("suite") ?? "contact") as VsmSuite;
if (!VSM_SUITES.includes(suite)) throw new Error("Unknown VSM suite");
let profile: Profile = query.get("profile") === "isolated" ? "isolated" : "parity";
let casterCount: CasterCount = 32;
let cameraPreset: CameraPreset = "hero";
let motion: Motion = "static";
let content = createVsmScene(suite, casterCount);
let renderer: Renderer;
let host: ReturnType<typeof createDevToolsHost>;
let ready = false;
let initialized = false;
let busy = false;
let disposed = false;
let captureLock = false;
let frameHandle = 0;
let motionOrigin = 0;
let firstRenderedAtMs: number | null = null;
let lastFrameAt = performance.now();
let cpuMs = 0;
let captureFrames = 120;
let warmupFrames = 32;
let statusText = "尚未采集";
let captureController: AbortController | undefined;
let sceneTask: Promise<void> = Promise.resolve();
let releaseTask: Promise<void> | undefined;
const lifetime = new AbortController();
const startedAt = performance.now();
const camera = new PerspectiveCamera();
camera.fovDegrees = MESA_CAMERA.fovDegrees;
camera.near = MESA_CAMERA.near;
camera.far = MESA_CAMERA.far;
const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.minDistance = 0.3;
orbit.maxDistance = 400;
orbit.maxPolarAngle = Math.PI * 0.49;
orbit.stopListenToKeyEvents();
const panel = new ExampleDebugPanel({ title: "VSM Lab", subtitle: "Mesa Commons / 太阳阴影实验台" });
panel.setEnabled(false);
let lastCapture: {
  conditions: ReturnType<typeof conditions>;
  parityHash: string;
  configurationHash: string;
  summary: ReturnType<typeof summarizeCapture>;
  capture: CaptureDocument;
  cpuRenderCallMs: ReturnType<typeof distribution>;
  configurationUnchanged: boolean;
  refinementAfter: unknown;
  resources: unknown;
} | null = null;
let hostSamples: number[] | null = null;
let failedMeasurement: { reason: string; capture: CaptureDocument | null } | null = null;

function editable(): void {
  if (!initialized || !ready || captureLock || busy || disposed)
    throw new Error("请等待当前操作完成，或先停止采集");
}
function fail(error: unknown): void {
  statusText = error instanceof Error ? error.message : String(error);
  panel.showError(error);
  phase.textContent = statusText;
  loading.classList.remove("complete");
  console.error(error);
}
function setCamera(
  position: readonly [number, number, number],
  target: readonly [number, number, number],
  cut = true
): void {
  camera.position.set(...position);
  orbit.target.set(...target);
  camera.lookAt(orbit.target);
  camera.update();
  orbit.reset();
  if (cut) renderer?.invalidateTemporalHistory();
}
function resetCamera(value: CameraPreset = cameraPreset): void {
  cameraPreset = value;
  motion = "static";
  if (value === "hero")
    setCamera(
      [MESA_CAMERA.position.x, MESA_CAMERA.position.y, MESA_CAMERA.position.z],
      [MESA_CAMERA.target.x, MESA_CAMERA.target.y, MESA_CAMERA.target.z]
    );
  if (value === "close-up") setCamera([2.2, 0.9, 2.8], [0, 0.2, 0]);
  if (value === "overhead") setCamera([0, 20, 0.01], [0, 0, 0]);
  if (value === "wide") setCamera([18, 15, 24], [0, 0.5, -1]);
  panel.invalidate();
}
resetCamera();

function applyProfile(): void {
  const isolated = profile === "isolated";
  renderer.fsr3_enabled = !isolated;
  renderer.temporal_jitter_enabled = !isolated;
  renderer.setResolutionScale(isolated ? 1 : MESA_RENDER_SETTINGS.renderScale);
  renderer.physical_clear_sky_ibl_updates_enabled = true;
  renderer.invalidateTemporalHistory();
}

async function switchScene(next: VsmSuite, count = casterCount): Promise<void> {
  editable();
  if (!VSM_SUITES.includes(next) || ![1, 8, 32, 128].includes(count))
    throw new RangeError("Invalid scene preset");
  busy = true;
  ready = false;
  loading.classList.remove("complete");
  phase.textContent = "切换并准备几何…";
  const previous = content;
  try {
    await renderer.releaseScene(previous.scene);
    previous.scene.dispose();
    if (disposed) return;
    content = createVsmScene(next, count);
    content.apply(skySettings);
    suite = next;
    casterCount = count;
    firstRenderedAtMs = null;
    lastCapture = null;
    motion = "static";
    renderer.physical_clear_sky_ibl_updates_enabled = true;
    await renderer.prepare(content.scene);
    if (!disposed) ready = true;
    renderer.invalidateTemporalHistory();
    statusText = "场景已切换，等待画面收敛";
  } finally {
    busy = false;
    panel.invalidate();
  }
}

function conditions() {
  return {
    suite,
    casterCount: content.metadata.casterCount,
    profile,
    motion,
    browser: navigator.userAgent,
    adapter: initialized ? renderer.adapter_info : null,
    vsmCapabilities: initialized ? renderer.vsmCapabilities : null,
    casters: content.casters.map((caster) => Array.from(caster.worldMatrix)),
    ground: { source: "shared-procedural", ...GROUND_SCENE_DEFAULTS, halfExtent: 15000, gridSpacing: 1 },
    environment: content.scene.physical_environment.snapshot(),
    sunIrradiance: SUN_IRRADIANCE,
    camera: {
      preset: cameraPreset,
      position: [camera.position.x, camera.position.y, camera.position.z],
      target: [orbit.target.x, orbit.target.y, orbit.target.z],
      fov: camera.fovDegrees,
      near: camera.near,
      far: camera.far
    },
    resolution: initialized ? renderer.resolutionEvidence() : null,
    renderer: initialized
      ? {
          vsm: renderer.shadowVisibilityEnabled,
          settings: renderer.vsmSettings,
          hzb: renderer.packed_visibility_hzb_enabled,
          sse: renderer.packed_visibility_sse_threshold,
          fsr3: renderer.fsr3_enabled,
          jitter: renderer.temporal_jitter_enabled,
          iblUpdates: renderer.physical_clear_sky_ibl_updates_enabled,
          probeSpacing: renderer.physical_clear_sky_probe_spacing_meters,
          exposure: renderer.fixedExposure,
          admission: renderer.frameAdmissionProfile,
          ao: renderer.ambientOcclusionSettings,
          reflections: renderer.screenSpaceReflectionsSettings,
          gi: renderer.surfelGiSettings,
          bloom: renderer.bloom_enabled,
          debug: renderer.render_debug_view
        }
      : null
  };
}
function report() {
  return {
    example: "vsm-lab",
    ready,
    busy,
    captureLock,
    disposed,
    error: panel.errorMessage,
    firstRenderedAtMs,
    startupMs: firstRenderedAtMs === null ? null : firstRenderedAtMs - startedAt,
    metadata: content.metadata,
    conditions: conditions(),
    capabilities: initialized ? renderer.vsmCapabilities : null,
    refinement: initialized ? renderer.sceneRefinementEvidence(content.scene) : null,
    initialization: initialized ? renderer.initializationEvidence(content.scene) : null,
    submission: initialized ? renderer.frameSubmissionEvidence() : null,
    captureProgress: renderer?.devtools.captureProgress ?? null,
    lastMeasurement: lastCapture ? { ...lastCapture, capture: undefined } : null,
    failedMeasurement: failedMeasurement
      ? { reason: failedMeasurement.reason, state: failedMeasurement.capture?.capture.state }
      : null,
    status: statusText
  };
}
function download(value: Blob, name: string): void {
  const url = URL.createObjectURL(value);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportJson(): void {
  download(
    new Blob([JSON.stringify({ report: report(), measurement: lastCapture, failedMeasurement }, null, 2)], {
      type: "application/json"
    }),
    `vsm-${suite}-${profile}.json`
  );
}
function screenshot(): Promise<void> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("截图失败"));
        return;
      }
      download(blob, `vsm-${suite}-${renderer.vsmSettings.debugView}-${renderer.frame_count}.png`);
      resolve();
    }, "image/png");
  });
}
function delay(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 25);
    signal.addEventListener("abort", abort, { once: true });
  });
}
async function waitReady(signal: AbortSignal): Promise<void> {
  const deadline = performance.now() + 120000;
  const initialFrame = renderer.frame_count;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const pipelines = renderer.pipelinePreparationEvidence();
    const refinement = renderer.sceneRefinementEvidence(content.scene);
    if (refinement?.phase === "failed")
      throw new Error(`Scene ${refinement.phase}: ${refinement.error ?? "capacity limit"}`);
    if (
      firstRenderedAtMs !== null &&
      renderer.frame_count >= initialFrame + 3 &&
      pipelines.queued === 0 &&
      pipelines.active === 0 &&
      refinement?.phase === "view-settled"
    )
      return;
    await delay(signal);
  }
  throw new Error(
    `等待管线/场景收敛超时：${JSON.stringify(renderer.sceneRefinementEvidence(content.scene))}`
  );
}
async function capture(options: { frames?: number; warmup?: number } = {}): Promise<typeof lastCapture> {
  editable();
  const frames = options.frames ?? captureFrames;
  const warmup = options.warmup ?? warmupFrames;
  if (
    !Number.isInteger(frames) ||
    frames < 1 ||
    frames > 512 ||
    !Number.isInteger(warmup) ||
    warmup < 0 ||
    warmup > 240
  ) {
    throw new RangeError("采集帧数 1..512，预热帧数 0..240");
  }
  if (!ready || document.visibilityState !== "visible") throw new Error("请保持已就绪的场景在前台");
  if (renderer.vsmSettings.debugView !== "none" || renderer.render_debug_view !== "none")
    throw new Error("性能采集请先关闭调试视图");
  const runtime = renderer.devtools;
  if (runtime.captureState && !["finalized", "partial"].includes(runtime.captureState))
    throw new Error("DevTools 已有采集在运行");
  captureLock = true;
  orbit.enabled = false;
  captureController = new AbortController();
  const signal = captureController.signal;
  const selectedMotion = motion;
  let captureStarted = false;
  motion = "static";
  try {
    failedMeasurement = null;
    panel.showError("");
    if (selectedMotion === "caster") {
      for (const [index, caster] of content.casters.entries())
        caster.position.set(...content.casterOrigins[index]!);
    }
    if (selectedMotion === "orbit") setCamera([8, 3, 0], [0, 0.5, 0]);
    if (selectedMotion === "dolly") setCamera([0, 2.6, 7.2], [0, 0.5, -256]);
    statusText = "等待静态场景和管线收敛…";
    panel.invalidate();
    await waitReady(signal);
    if (profile === "isolated") renderer.physical_clear_sky_ibl_updates_enabled = false;
    const configuration = { ...conditions(), motion: selectedMotion };
    const parity = {
      ...configuration,
      renderer: configuration.renderer && {
        ...configuration.renderer,
        vsm: undefined,
        settings: undefined
      }
    };
    const parityHash = await signature(parity);
    const configurationHash = await signature(configuration);
    motion = selectedMotion;
    motionOrigin = renderer.frame_count;
    const stableConfiguration = () => {
      const current = conditions();
      return {
        ...current,
        casters: selectedMotion === "caster" ? undefined : current.casters,
        camera:
          selectedMotion === "orbit" || selectedMotion === "dolly"
            ? { ...current.camera, position: undefined, target: undefined }
            : current.camera
      };
    };
    const expectedConfiguration = JSON.stringify(stableConfiguration());
    hostSamples = [];
    host.beginCapture({
      frames,
      warmup,
      vsmHeaders: true,
      geometryHeaders: true,
      conditions: {
        scene: `${suite}/${parityHash}`,
        camera: JSON.stringify(configuration.camera),
        residency: "view-settled before capture; movement recorded separately",
        thermal: null
      }
    });
    captureStarted = true;
    statusText = `采集中：${frames} 帧，预热 ${warmup} 帧`;
    const deadline = performance.now() + 150000;
    while (runtime.captureState !== "finalized" && runtime.captureState !== "partial") {
      if (runtime.captureState === null) throw new Error("采集被其他控件释放");
      if (performance.now() > deadline) throw new Error("采集超时");
      if (document.visibilityState !== "visible") throw new Error("采集期间页面进入后台");
      if (JSON.stringify(stableConfiguration()) !== expectedConfiguration)
        throw new Error("采集期间配置发生变化");
      await delay(signal);
    }
    const captured = runtime.captureDocument();
    lastCapture = {
      conditions: configuration,
      parityHash,
      configurationHash,
      summary: summarizeCapture(captured),
      capture: captured,
      cpuRenderCallMs: distribution(hostSamples),
      configurationUnchanged: JSON.stringify(stableConfiguration()) === expectedConfiguration,
      refinementAfter: renderer.sceneRefinementEvidence(content.scene),
      resources: renderer.memoryEvidence()
    };
    statusText = `${captured.capture.state} · GPU 完整 ${lastCapture.summary.completeGpuFrames}/${captured.frames.length}`;
    return lastCapture;
  } catch (error) {
    if (captureStarted && runtime.captureState) {
      if (!["finalized", "partial"].includes(runtime.captureState)) runtime.stopCapture("lab-capture-failed");
      const deadline = performance.now() + 12000;
      while (runtime.captureState === "draining" && performance.now() < deadline && !disposed) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    failedMeasurement = {
      reason: error instanceof Error ? error.message : String(error),
      capture:
        captureStarted && (runtime.captureState === "partial" || runtime.captureState === "finalized")
          ? runtime.captureDocument()
          : null
    };
    throw error;
  } finally {
    if (runtime.captureState && !["finalized", "partial"].includes(runtime.captureState))
      runtime.stopCapture("lab-capture-stopped");
    hostSamples = null;
    motion = "static";
    captureLock = false;
    captureController = undefined;
    orbit.enabled = true;
    panel.invalidate();
  }
}

const sceneFolder = panel.folder("场景 / 视角", true);
panel.bind(sceneFolder, {
  label: "几何套件",
  read: () => suite,
  write: (value: VsmSuite) => {
    sceneTask = switchScene(value);
    void sceneTask.catch(fail);
  },
  options: { options: Object.fromEntries(VSM_SUITES.map((value) => [value, value])) }
});
panel.bind(sceneFolder, {
  label: "Scale 数量",
  read: () => String(casterCount),
  write: (value: string) => {
    sceneTask = switchScene(suite, Number(value) as CasterCount);
    void sceneTask.catch(fail);
  },
  options: { options: { "1": "1", "8": "8", "32": "32", "128": "128" } }
});
panel.bind(sceneFolder, {
  label: "运行档位",
  read: () => profile,
  write: (value: Profile) => {
    editable();
    profile = value;
    applyProfile();
  },
  options: { options: { "Sky 原配置": "parity", "原生分辨率 / 静态采样": "isolated" } }
});
panel.bind(sceneFolder, {
  label: "视角",
  read: () => cameraPreset,
  write: (value: CameraPreset) => {
    editable();
    resetCamera(value);
  },
  options: { options: { "Sky 默认": "hero", 接触近景: "close-up", 俯视: "overhead", 广角全景: "wide" } }
});
panel.bind(sceneFolder, {
  label: "运动",
  read: () => motion,
  write: (value: Motion) => {
    editable();
    motion = value;
    motionOrigin = renderer.frame_count;
  },
  options: { options: { 静止: "static", "Caster 往复": "caster", 相机环绕: "orbit", 相机推进: "dolly" } }
});
panel.note(
  sceneFolder,
  "默认与 Sky 共用太阳、天空和地面参数。网格/Scale 建议广角，offscreen 使用默认视角。运动每个提交帧前进 1/60 秒。"
);

const vsmFolder = panel.folder("VSM", true);
panel.bind(vsmFolder, {
  label: "启用阴影",
  read: () => renderer?.shadowVisibilityEnabled ?? true,
  write: (value: boolean) => {
    editable();
    renderer.shadowVisibilityEnabled = value;
    renderer.invalidateTemporalHistory();
  }
});
const setVsm = (patch: Partial<VsmSettings>) => {
  editable();
  renderer.setVsmSettings(patch);
};
panel.bind(vsmFolder, {
  label: "过滤器",
  read: () => renderer?.vsmSettings.filterMode ?? "stable-pcf",
  write: (value: VsmSettings["filterMode"]) => setVsm({ filterMode: value }),
  options: { options: { Point: "point", "Stable PCF": "stable-pcf", "Soft PCSS": "soft-pcss" } }
});
for (const [key, label, min, max, step] of [
  ["lightSize", "PCSS 光源大小", 0, 16, 0.1],
  ["depthBiasTexels", "深度偏移 / texel", 0, 16, 0.1],
  ["angularBiasTexels", "角度偏移 / texel", 0, 16, 0.1],
  ["clipExtentScale", "Clip 范围倍数", 0.25, 4, 0.25],
  ["clipSelectionBias", "Clip 选择倍数", 1, 8, 0.25],
  ["clipTransitionRatio", "Clip 过渡比例", 0, 0.35, 0.01],
  ["shadowLodErrorTexels", "阴影 LOD 误差", 0.1, 8, 0.1],
  ["dirtyPageBudget", "每帧脏页预算", 1, 2048, 1]
] as const)
  panel.bind(vsmFolder, {
    label,
    read: () => renderer?.vsmSettings[key] ?? VSM_DEFAULT_SETTINGS[key],
    write: (value: number) => setVsm({ [key]: value }),
    options: { min, max, step }
  });
panel.bind(vsmFolder, {
  label: "调试显示",
  read: () => renderer?.vsmSettings.debugView ?? "none",
  write: (value: VsmSettings["debugView"]) => setVsm({ debugView: value }),
  options: {
    options: { 最终画面: "none", 可见性: "visibility", "Clip 层级": "clip-level", 页状态: "page-state" }
  }
});
panel.action(vsmFolder, "重建阴影页", () => {
  editable();
  renderer.invalidateVsmPages();
});
panel.action(vsmFolder, "恢复 VSM 默认", () => setVsm(VSM_DEFAULT_SETTINGS));
panel.note(vsmFolder, "页状态：绿=fine，蓝=coarse，洋红=missing，红=stale，黄=dirty。PCSS 使用 lightSize。");

const skyFolder = panel.folder("太阳 / 诊断", false);
const skySettings = { ...SKY_SCENE_DEFAULTS };
for (const [key, label, min, max] of [
  ["sunAzimuth", "太阳方位", 0, 360],
  ["sunElevation", "太阳高度", 5, 85]
] as const)
  panel.bind(skyFolder, {
    label,
    read: () => skySettings[key],
    write: (value: number) => {
      editable();
      skySettings[key] = value;
      content.apply(skySettings);
      renderer.physical_clear_sky_ibl_updates_enabled = true;
    },
    options: { min, max, step: 1 }
  });
panel.bind(skyFolder, {
  label: "仅直射光",
  read: () => skySettings.lightingView === "direct-only",
  write: (value: boolean) => {
    editable();
    skySettings.lightingView = value ? "direct-only" : "all";
    skySettings.aerial = !value;
    content.apply(skySettings);
  }
});
panel.action(skyFolder, "恢复 Mesa 光照", () => {
  editable();
  Object.assign(skySettings, SKY_SCENE_DEFAULTS);
  content.apply(skySettings);
  renderer.physical_clear_sky_ibl_updates_enabled = true;
});

const captureFolder = panel.folder("采集 / 导出", true);
panel.bind(captureFolder, {
  label: "采集帧数",
  read: () => captureFrames,
  write: (value: number) => {
    editable();
    if (!Number.isInteger(value) || value < 1 || value > 512) throw new RangeError("Frames 1..512");
    captureFrames = value;
  },
  options: { min: 1, max: 512, step: 1 }
});
panel.bind(captureFolder, {
  label: "预热帧数",
  read: () => warmupFrames,
  write: (value: number) => {
    editable();
    warmupFrames = Math.max(0, Math.floor(value));
  },
  options: { min: 0, max: 240, step: 1 }
});
panel.action(captureFolder, "采集 GPU 帧", () =>
  capture()
    .then(() => undefined)
    .catch(fail)
);
panel.action(captureFolder, "停止采集", () => captureController?.abort(new Error("用户停止采集")));
panel.action(captureFolder, "导出 JSON", exportJson);
panel.action(captureFolder, "保存 PNG", screenshot);
panel.note(
  captureFolder,
  "采集前等待静态 view-settled。Isolated 在此后冻结已提交 IBL。运动、无阴影、调试视图分别记录；统计来自 DevTools 原始帧。"
);
const statusOutput = document.createElement("pre");
statusOutput.className = "example-panel-output";
panel.content(captureFolder, statusOutput);
panel.onRefresh(
  () => {
    statusOutput.textContent = JSON.stringify(
      {
        status: statusText,
        refinement: renderer?.sceneRefinementEvidence(content.scene),
        progress: renderer?.devtools.captureProgress,
        summary: lastCapture?.summary ?? null
      },
      null,
      2
    );
  },
  { intervalMs: 1000 }
);
panel.metric("Render call", () => `${cpuMs.toFixed(2)} ms`);
panel.metric("Submitted", () => String(renderer?.frame_count ?? 0));

function resize(): void {
  if (!renderer?.device) return;
  renderer.resize(Math.max(320, innerWidth), Math.max(240, innerHeight));
  camera.aspect = Math.max(320, innerWidth) / Math.max(240, innerHeight);
  camera.update();
  orbit.updateViewportSize();
}
function animate(): void {
  if (motion === "static") return;
  const seconds = (renderer.frame_count - motionOrigin) / 60;
  if (motion === "caster" && content.casters[0])
    content.casters[0].position.x = content.casterOrigins[0]![0] + Math.sin(seconds) * 1.5;
  if (motion === "orbit")
    setCamera([Math.cos(seconds * 0.2) * 8, 3, Math.sin(seconds * 0.2) * 8], [0, 0.5, 0], false);
  if (motion === "dolly")
    setCamera([0, 2.6, 7.2 - (1 - Math.cos(seconds * 0.3)) * 100], [0, 0.5, -256], false);
}
function frame(now: number): void {
  if (disposed) return;
  frameHandle = requestAnimationFrame(frame);
  if (!ready || busy || document.visibilityState !== "visible") return;
  try {
    const delta = Math.max(0, Math.min(0.1, (now - lastFrameAt) / 1000));
    lastFrameAt = now;
    animate();
    if (!captureLock && motion === "static") orbit.update(delta);
    const before = renderer.frame_count;
    const begin = performance.now();
    const recording = renderer.devtools.captureState === "recording";
    renderer.render(content.scene, camera, 1 / 60);
    cpuMs = performance.now() - begin;
    if (hostSamples && recording && renderer.frame_count > before && hostSamples.length < 4096)
      hostSamples.push(cpuMs);
    if (firstRenderedAtMs === null && renderer.frame_count > before) {
      firstRenderedAtMs = performance.now();
      loading.classList.add("complete");
      phase.textContent = `就绪 · ${suite}`;
      elapsed.textContent = `${((firstRenderedAtMs - startedAt) / 1000).toFixed(1)} s`;
    }
  } catch (error) {
    ready = false;
    fail(error);
  }
}
async function release(): Promise<void> {
  if (releaseTask) return releaseTask;
  disposed = true;
  ready = false;
  captureController?.abort(new Error("Lab disposed"));
  cancelAnimationFrame(frameHandle);
  lifetime.abort();
  orbit.dispose();
  host?.disposeUi();
  panel.dispose();
  releaseTask = (async () => {
    try {
      await sceneTask;
      await renderer?.releaseScene(content.scene);
      content.scene.dispose();
    } finally {
      renderer?.destroy();
    }
  })();
  return releaseTask;
}
async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU unavailable");
  const imageTextureKernels = await exampleImageKernels();
  if (disposed) return;
  renderer = new Renderer({
    autoExposure: false,
    fixedExposure: MESA_RENDER_SETTINGS.fixedExposure,
    enableVsm: true,
    enablePhysicalEnvironment: true,
    imageTextureKernels,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    renderScale: profile === "parity" ? MESA_RENDER_SETTINGS.renderScale : 1,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    devtoolsBudget: DEMO_CAPTURE_BUDGET
  });
  renderer.packed_visibility_hzb_enabled = MESA_RENDER_SETTINGS.hzb;
  renderer.packed_visibility_sse_threshold = MESA_RENDER_SETTINGS.sse;
  renderer.bloom_enabled = false;
  await renderer.initialize({ context });
  if (disposed) {
    renderer.destroy();
    return;
  }
  initialized = true;
  applyProfile();
  renderer.setPhysicalClearSkyProbeSpacingMeters(
    MESA_RENDER_SETTINGS.clearSkyProbeHorizontalStepMeters,
    MESA_RENDER_SETTINGS.clearSkyProbeVerticalStepMeters
  );
  renderer.devtools.setMode("off");
  renderer.device.addEventListener("uncapturederror", (event) => fail(new Error(event.error.message)), {
    signal: lifetime.signal
  });
  resize();
  phase.textContent = "准备场景几何与材质…";
  await renderer.prepare(content.scene);
  if (disposed) return;
  host = createDevToolsHost({
    renderer: () => renderer,
    report,
    release,
    setCamera: (position, target, cut) => {
      editable();
      setCamera(position, target, cut);
    },
    closeView: () => void release()
  });
  ready = true;
  panel.setEnabled(true);
  frameHandle = requestAnimationFrame(frame);
}
Object.assign(window, {
  vsmLab: {
    report,
    compareMeasurements,
    capture,
    exportJson,
    screenshot,
    release,
    setSuite: (value: VsmSuite, count?: CasterCount) => {
      sceneTask = switchScene(value, count);
      return sceneTask;
    },
    setVsmSettings: setVsm,
    setCameraPreset: (value: CameraPreset) => {
      editable();
      resetCamera(value);
    },
    setMotion: (value: Motion) => {
      editable();
      motion = value;
      motionOrigin = renderer.frame_count;
    },
    setProfile: (value: Profile) => {
      editable();
      profile = value;
      applyProfile();
    },
    setShadows: (value: boolean) => {
      editable();
      renderer.shadowVisibilityEnabled = value;
      renderer.invalidateTemporalHistory();
    },
    stopCapture: () => captureController?.abort(new Error("用户停止采集")),
    devtools: () => host
  }
});
orbit.addEventListener("start", () => {
  if (!captureLock) motion = "static";
});
window.addEventListener("resize", resize, { signal: lifetime.signal });
window.addEventListener("pagehide", () => void release().catch(console.error), { once: true });
void start().catch(fail);
