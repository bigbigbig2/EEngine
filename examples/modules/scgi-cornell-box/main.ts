import {
  OrbitControls,
  PerspectiveCamera,
  PointLight,
  Renderer,
  Scene,
  ShadeImage,
  ShadeTexture,
  type RenderDebugView
} from "../../../OEngine/src/index.ts";
import { Sampler2D } from "../../../OEngine/src/texture/Sampler2D.ts";
import {
  surfaceCacheGiSettings,
  type SurfaceCacheGiSettings
} from "../../../OEngine/src/render/gi/SurfaceCacheGiSettings.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { COLOR_VIEWS, GI_VIEWS, resolveViewSelection, viewDescription } from "./views.ts";

interface SceneInfo {
  sourceSha256: string;
  camera: {
    position: [number, number, number];
    target: [number, number, number];
    fovDegrees: number;
    near: number;
    far: number;
  };
  point: {
    position: [number, number, number];
    color: [number, number, number];
    intensityCandela: number;
    distance: number;
  };
  ambient: { linearColor: [number, number, number]; intensity: number };
  differences: string[];
}
const element = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing Cornell element #${id}`);
  return value as T;
};
const input = (id: string) => element<HTMLInputElement>(id);
const canvas = element<HTMLCanvasElement>("viewport");
const scene = new Scene();
const camera = new PerspectiveCamera();
camera.transform.position.set(0, 10, 30);
const orbit = new OrbitControls(camera, canvas);
orbit.keyboard.stop();
orbit.enableDamping = false;
orbit.minDistance = 1;
orbit.maxDistance = 100;
const point = new PointLight();
scene.add(point);
const abort = new AbortController();
const events = new AbortController();
const defaults = surfaceCacheGiSettings({
  enabled: true,
  resolution: 24,
  cascades: 3,
  voxelSize: 1,
  cacheFocus: [0, 7, 0],
  patches: 8192,
  updateMode: "all-active",
  updates: 128,
  requests: 8192,
  bounceRequests: 512,
  hemisphereSamples: 2,
  connectionSamples: 2,
  lightSamples: 128,
  batchRays: 2048,
  maximumLights: 32,
  primitiveCapacity: 4096,
  queryMaximumBytes: 64 * 1024 ** 2,
  gather: false,
  gatherTile: 12,
  gatherDirections: 64,
  gatherBatchRays: 65536,
  gatherDistance: 3,
  gatherUpdatePeriod: 4
});
let renderer: Renderer | undefined;
let sceneInfo: SceneInfo | undefined;
let cooked: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
let initializing: Promise<void> | undefined;
let startup: Promise<void> | undefined;
let loading: ReturnType<typeof loadCookedScene> | undefined;
let initialized = false;
let ready = false;
let disposed = false;
let failure: string | null = null;
let running = !new URLSearchParams(location.search).has("paused");
let busy = false;
let queuedOperations = 0;
let frameTask: Promise<void> = Promise.resolve();
let operations: Promise<void> = Promise.resolve();
let releasePromise: Promise<void> | undefined;
let disposeDevTools: (() => void) | undefined;
let raf = 0;
let settingsFrame = 0;
let baselineFrame = 0;
let lastTime = 0;
let fpsFrame = 0;
let fpsTime = performance.now();
let submittedFps = 0;
let ambientEnabled = false;
let appliedView = "combined";
let appliedExposure = 1;
let temporalRequested = true;
let settingsTimer = 0;
let cameraDirty = false;
const gpuErrors: string[] = [];
const base = "/modules/scgi-cornell-box/assets/";

function resetCamera(): void {
  if (!sceneInfo) return;
  const view = sceneInfo.camera;
  camera.fov_degrees = view.fovDegrees;
  camera.near = view.near;
  camera.far = view.far;
  camera.transform.position.set(...view.position);
  camera.transform.lookAt({ x: view.target[0], y: view.target[1], z: view.target[2] });
  orbit.target.set(...view.target);
  orbit.reset();
  camera.update();
  renderer?.invalidateTemporalHistory();
}

function resize(): void {
  if (!renderer || !initialized || disposed) return;
  const width = document.documentElement.clientWidth;
  const height = document.documentElement.clientHeight;
  if (width < 1 || height < 1) return;
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function setAmbient(enabled: boolean): void {
  if (enabled === ambientEnabled) return;
  if (enabled) {
    const sampler = Sampler2D.float32(4, 16, 16);
    const color = sceneInfo!.ambient.linearColor;
    // Constant L = ambient irradiance / PI; diffuse-only correspondence, not
    // an AmbientLight port. Specular and world miss illumination differ.
    for (let at = 0; at < sampler.data.length; at += 4) {
      for (let channel = 0; channel < 3; channel++) {
        sampler.data[at + channel] = (color[channel]! * sceneInfo!.ambient.intensity) / Math.PI;
      }
      sampler.data[at + 3] = 1;
    }
    const image = ShadeImage.fromSampler2D(sampler);
    image.color_space = 2;
    scene.lights.environment = ShadeTexture.from(image);
  } else {
    // The public SceneLights getter is historically typed non-null, although
    // undefined is its actual initial/absent value and Renderer checks it.
    scene.lights.environment = undefined as unknown as ShadeTexture;
  }
  ambientEnabled = enabled;
}

function applySettings(): boolean {
  if (!renderer) return false;
  for (const field of element("settings").querySelectorAll<HTMLInputElement>("input[type=number]")) {
    if (!field.checkValidity()) {
      element("error").textContent = `参数超出范围：${field.id}，请检查数值与步长。`;
      setApplyState("参数未应用", "error");
      return false;
    }
  }
  const view = element<HTMLSelectElement>("view").value;
  const gather = input("gather").checked;
  if (["residual", "gather-confidence", "gather-source"].includes(view) && !gather) {
    element("error").textContent = "Gather 产物不存在：请先开启 Gather，再选择其调试视图。当前配置未改变。";
    setApplyState("视图未应用", "error");
    return false;
  }
  let settings: SurfaceCacheGiSettings;
  try {
    settings = surfaceCacheGiSettings({
      ...defaults,
      enabled: input("enabled").checked && view !== "direct",
      multiBounce: input("multi").checked,
      gather,
      voxelSize: Number(input("voxel").value),
      cacheFocus: [orbit.target.x, orbit.target.y, orbit.target.z],
      updateMode: element<HTMLSelectElement>("update-profile").value as SurfaceCacheGiSettings["updateMode"],
      updates: Number(input("updates").value),
      lightSamples: element<HTMLSelectElement>("update-profile").value === "all-active" ? 128 : 32,
      hemisphereSamples: Number(input("samples").value),
      spatial: input("spatial").checked,
      post: input("post").checked,
      debug: GI_VIEWS.has(view) ? (view as SurfaceCacheGiSettings["debug"]) : "off"
    });
  } catch (error) {
    if (!(error instanceof RangeError || error instanceof TypeError)) throw error;
    element("error").textContent = error.message;
    setApplyState("参数未应用", "error");
    return false;
  }
  if (!settings.enabled && GI_VIEWS.has(view)) {
    element("error").textContent = "GI 调试视图需要开启世界 GI。当前配置未改变。";
    setApplyState("视图未应用", "error");
    return false;
  }
  element("error").textContent = "";
  const previous = renderer.surfaceCacheGiSettings;
  if (
    Object.keys(settings).some(
      (key) => settings[key as keyof SurfaceCacheGiSettings] !== previous[key as keyof SurfaceCacheGiSettings]
    )
  ) {
    renderer.setSurfaceCacheGiSettings(settings);
  }
  renderer.setAmbientOcclusionSettings({
    enabled: input("ao").checked || view === "ao",
    radiusMeters: 0.5,
    metersPerWorldUnit: 1,
    quality: "high",
    denoisePasses: 1
  });
  renderer.render_debug_view = (
    ["depth", "velocity"].includes(view) ? view : view === "ao" ? "ambient-occlusion" : "none"
  ) as RenderDebugView;
  const temporal = temporalRequested && COLOR_VIEWS.has(view);
  renderer.fsr3_enabled = temporal;
  renderer.temporal_jitter_enabled = temporal;
  renderer.setFixedExposure(Number(input("exposure").value));
  point.intensity = Number(input("point").value);
  setAmbient(input("ambient").checked);
  renderer.invalidateTemporalHistory();
  appliedView = view;
  appliedExposure = Number(input("exposure").value);
  settingsFrame = renderer.frame_count;
  refreshControls();
  return true;
}

function setApplyState(text: string, state = "ready"): void {
  element("apply-state").textContent = text;
  element("apply-state").dataset.state = state;
}

function refreshControls(): void {
  if (!renderer || disposed) return;
  const settings = renderer.surfaceCacheGiSettings;
  const gi = settings.enabled;
  const gather = gi && settings.gather;
  const ao = renderer.ambientOcclusionSettings.enabled;
  const temporal = renderer.fsr3_enabled;
  input("enabled").checked = gi;
  input("gather").checked = gather;
  input("ao").checked = ao;
  input("temporal").checked = temporal;
  input("temporal").disabled = !COLOR_VIEWS.has(appliedView);
  for (const id of ["multi", "voxel", "updates", "samples", "spatial", "post"]) input(id).disabled = !gi;
  input("updates").disabled = !gi || element<HTMLSelectElement>("update-profile").value === "all-active";
  input("exposure").disabled = ["ao", "depth", "velocity"].includes(appliedView);
  element("temporal-note").textContent = COLOR_VIEWS.has(appliedView)
    ? temporal
      ? "当前：FSR3 Native AA + 抖动，原生分辨率。"
      : "当前：单帧颜色输出，无抖动。"
    : "当前诊断产品绕过颜色 AA；回到最终着色会恢复你的 AA 选择。";
  element("ao-note").textContent = ao
    ? "AO 已启用：作用于环境与 micro-shadow，不重复压暗已含几何可见性的 SCGI；查看 AO 输出确认它的效果。"
    : "AO 关闭。选择 AO 输出时会自动开启。";
  element("hint").textContent = viewDescription(appliedView, gather);
  const stage = (id: string, active: boolean) => {
    element(`stage-${id}`).textContent = active ? "ON" : "OFF";
    document.querySelector<HTMLElement>(`[data-stage="${id}"]`)!.dataset.active = String(active);
  };
  stage("cache", gi);
  stage("query", gi);
  stage("filter", gi);
  stage("gather", gather);
  stage("ao", ao);
  stage("temporal", temporal);
  element("stage-filter-detail").textContent = !gi
    ? "世界 GI 关闭"
    : ["A0", ...(settings.spatial ? ["A1 spatial"] : []), ...(settings.post ? ["A2 temporal"] : [])].join(
        " → "
      );
  element("stage-temporal-title").textContent = temporal ? "FSR3 Native AA" : "Temporal Bypass";
  element("stage-temporal-detail").textContent = temporal
    ? "HDR / Motion / Depth → 最终重建"
    : "诊断或 AA 关闭 / 原生单帧输出";
  element("pipeline-state").textContent = gi ? "WORLD GI" : "DIRECT";
}

async function applyAndDraw(): Promise<void> {
  if (!applySettings()) return;
  setApplyState("提交中", "pending");
  // A paused view must consume a new submission, not merely change CPU state.
  await frames(renderer!.surfaceCacheGiSettings.gather ? 2 : 1);
  if (!disposed) setApplyState(`已应用 · F${renderer!.frame_count}`);
}

function settingsChanged(id: string): void {
  if (!ready || disposed) return;
  clearTimeout(settingsTimer);
  if (id === "temporal") temporalRequested = input("temporal").checked;
  const selection = resolveViewSelection(
    {
      view: element<HTMLSelectElement>("view").value,
      gi: input("enabled").checked,
      gather: input("gather").checked,
      ao: input("ao").checked
    },
    id
  );
  element<HTMLSelectElement>("view").value = selection.view;
  input("enabled").checked = selection.gi;
  input("gather").checked = selection.gather;
  input("ao").checked = selection.ao;
  setApplyState("应用中", "pending");
  void enqueue(applyAndDraw).catch(fail);
}

function report() {
  return {
    scope: "Interactive wiring/debug example, not SCGI-10 qualification or SSGI algorithm adoption",
    ready,
    disposed,
    failure,
    running,
    busy,
    sourceInfo: sceneInfo ?? null,
    sourceIdentity: cooked?.manifest.source ?? null,
    frame: renderer?.frame_count ?? 0,
    settingsFrame,
    baselineFrame,
    view: appliedView,
    temporalRequested,
    camera: {
      position: camera.transform.position.toArray(),
      target: orbit.target.toArray(),
      fovDegrees: camera.fov_degrees,
      near: camera.near,
      far: camera.far
    },
    gi: renderer?.surfaceCacheGiSettings ?? null,
    ao: renderer?.ambientOcclusionSettings ?? null,
    actual: {
      pointCandela: point.intensity,
      pointDistance: point.distance,
      mainViewPointShadows: false,
      ambient: ambientEnabled ? "constant-IBL-approximation" : "off",
      background: ambientEnabled ? "constant-IBL" : "black",
      fixedExposure: appliedExposure,
      toneMapping: "neutral",
      vsm: false,
      sky: false,
      sssr: false,
      bloom: false
    },
    viewport: { width: canvas.width, height: canvas.height, devicePixelRatio, requestedPixelRatio: 1 },
    scgi: initialized && !disposed ? (renderer?.surfaceCacheGiEvidence() ?? null) : null,
    memory: initialized && !disposed ? (renderer?.memoryEvidence() ?? null) : null,
    temporal: initialized && !disposed ? (renderer?.temporalHistoryEvidence() ?? null) : null,
    submission: initialized && !disposed ? (renderer?.frameSubmissionEvidence() ?? null) : null,
    adapter: initialized ? (renderer?.adapter_info ?? null) : null,
    submittedFps,
    gpuErrors: [...gpuErrors]
  };
}

function availability(): void {
  element<HTMLFieldSetElement>("settings").disabled = !ready || busy || disposed;
  element<HTMLButtonElement>("run").disabled = !ready || busy || disposed;
  element("run").textContent = running ? "暂停" : "继续";
  orbit.enabled = ready && !busy && !disposed;
}

async function draw(delta = 0): Promise<void> {
  if (!renderer || disposed) return;
  const focus = renderer.surfaceCacheGiSettings.cacheFocus;
  const target = orbit.target;
  if (focus === null || focus[0] !== target.x || focus[1] !== target.y || focus[2] !== target.z) {
    renderer.setSurfaceCacheGiSettings({ cacheFocus: [target.x, target.y, target.z] });
  }
  const before = renderer.frame_count;
  const deadline = performance.now() + 120000;
  // SCGI preparation may defer encoding. Retrying does not advance camera or
  // simulation and never submits an independent effect command.
  while (!disposed && renderer.frame_count === before) {
    if (performance.now() > deadline) throw new Error("SCGI frame preparation exceeded 120 seconds");
    renderer.render(camera, scene, delta);
    if (renderer.deviceLost) throw new Error("WebGPU device lost");
    if (renderer.frame_count === before) await new Promise((accept) => setTimeout(accept, 8));
  }
}

function enqueue(action: () => Promise<void> | void): Promise<void> {
  queuedOperations++;
  busy = true;
  availability();
  const work = operations.then(async () => {
    await frameTask;
    if (!disposed) await action();
  });
  operations = work.then(
    () => {
      busy = --queuedOperations > 0;
      availability();
    },
    (error) => {
      busy = --queuedOperations > 0;
      fail(error);
    }
  );
  return work;
}

function loop(time: number): void {
  if (disposed) return;
  const delta = lastTime ? Math.min((time - lastTime) / 1000, 0.1) : 1 / 60;
  lastTime = time;
  if (ready && !busy) orbit.update(delta);
  if (ready && running && !busy) {
    cameraDirty = false;
    frameTask = draw(delta);
    void frameTask.then(() => {
      if (!disposed) raf = requestAnimationFrame(loop);
    }, fail);
  } else if (ready && !busy && cameraDirty) {
    cameraDirty = false;
    frameTask = draw(delta);
    void frameTask.then(() => {
      if (!disposed) raf = requestAnimationFrame(loop);
    }, fail);
  } else {
    raf = requestAnimationFrame(loop);
  }
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function frames(count: number): Promise<void> {
  if (!Number.isSafeInteger(count) || count < 1 || count > 4096)
    throw new RangeError("Observation frames must be in [1, 4096]");
  orbit.update(0);
  for (let index = 0; index < count && !disposed; index++) {
    element("phase").textContent = `观察累积 ${index + 1}/${count}；不是收敛保证`;
    await draw();
  }
  if (!disposed) await renderer!.device.queue.onSubmittedWorkDone();
  if (!disposed) element("phase").textContent = "生产管线已接通 / 观察模式";
}

async function release(): Promise<void> {
  return (releasePromise ??= (async () => {
    disposed = true;
    ready = false;
    running = false;
    cancelAnimationFrame(raf);
    clearInterval(metricsTimer);
    clearTimeout(settingsTimer);
    abort.abort();
    events.abort();
    orbit.dispose();
    disposeDevTools?.();
    availability();
    // Abort is expected only after explicit release/failure. Rendering errors
    // are reported at their original call site before this cleanup joins them.
    await Promise.allSettled([startup, initializing, loading, frameTask, operations]);
    try {
      if (initialized) await renderer?.releaseScene(scene);
    } finally {
      cooked?.dispose();
      cooked = undefined;
      renderer?.destroy();
      element("phase").textContent = failure ? "失败 / 已释放" : "已释放资源";
    }
  })());
}

function fail(error: unknown): void {
  if (disposed) return;
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  element("error").textContent = failure;
  console.error(error);
  void release().catch(console.error);
}

async function start(): Promise<void> {
  const response = await fetch(base + "scene-info.json", { signal: abort.signal });
  if (!response.ok) throw new Error("缺少 Cornell 离线资源：运行 npm run cook:scgi-cornell");
  sceneInfo = (await response.json()) as SceneInfo;
  point.position.set(...sceneInfo.point.position);
  point.color.setRGB(...sceneInfo.point.color);
  point.distance = sceneInfo.point.distance;
  point.intensity = sceneInfo.point.intensityCandela;
  point.casts_shadow = true; // Authored intent; no false main-view shadow claim.
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas unavailable");
  renderer = new Renderer({
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: false,
    enablePhysicalEnvironment: false,
    autoExposure: false,
    fixedExposure: 1,
    renderScale: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    surfaceCacheGi: defaults
  });
  initializing = renderer.initialize({ context }).then(() => {
    initialized = true;
  });
  await initializing;
  if (disposed) return;
  renderer.device.addEventListener(
    "uncapturederror",
    (event) => {
      if (gpuErrors.length < 64) gpuErrors.push(event.error.message);
      fail(new Error(event.error.message));
    },
    { signal: events.signal }
  );
  renderer.pixel_ratio = 1;
  renderer.bloom_enabled = false;
  renderer.setToneMapping("neutral");
  renderer.devtools.setMode("off");
  resize();
  resetCamera();
  loading = loadCookedScene(
    renderer,
    scene,
    new URL(base + "cooked/", location.href).href,
    abort.signal,
    (message) => {
      element("phase").textContent = message;
    },
    64 * 1024 ** 2
  );
  cooked = await loading;
  if (disposed) return;
  if (cooked.manifest.source.sha256 !== sceneInfo.sourceSha256)
    throw new Error("Cornell metadata/product source mismatch");
  applySettings();
  await draw();
  if (disposed) return;
  baselineFrame = renderer.frame_count;
  ready = true;
  element("phase").textContent = "生产管线已接通 / 观察模式";
  setApplyState("自动应用已开启");
  availability();
  if (new URLSearchParams(location.search).get("devtools") === "1") {
    const { mountDemoDevTools } = await import("../../shared/devtools-host.ts");
    const disposeUi = await mountDemoDevTools(renderer);
    if (disposed) disposeUi();
    else disposeDevTools = disposeUi;
  }
  if (!disposed) raf = requestAnimationFrame(loop);
}

function on(id: string, action: () => Promise<void> | void): void {
  element(id).addEventListener(
    "click",
    () => {
      void enqueue(action).catch((error) => {
        if (!disposed) fail(error);
      });
    },
    { signal: events.signal }
  );
}
on("apply", applyAndDraw);
on("defaults", async () => {
  for (const [id, value] of Object.entries({
    enabled: true,
    multi: true,
    gather: false,
    ao: false,
    temporal: true,
    ambient: false,
    spatial: true,
    post: true
  }))
    input(id).checked = value;
  for (const [id, value] of Object.entries({ exposure: 1, point: 100, voxel: 1, updates: 128, samples: 2 }))
    input(id).value = String(value);
  element<HTMLSelectElement>("update-profile").value = "all-active";
  input("updates").disabled = true;
  element<HTMLSelectElement>("view").value = "combined";
  temporalRequested = true;
  await applyAndDraw();
});
on("reset-camera", async () => {
  resetCamera();
  await frames(1);
});
on("reset-gi", async () => {
  const desired = renderer!.surfaceCacheGiSettings;
  renderer!.setSurfaceCacheGiSettings({ enabled: false });
  await draw();
  renderer!.setSurfaceCacheGiSettings(desired);
  renderer!.invalidateTemporalHistory();
  baselineFrame = renderer!.frame_count;
  await frames(desired.gather ? 2 : 1);
  setApplyState(`GI 已清空 · F${renderer!.frame_count}`);
});
on("warm", () => frames(64));
on("step", () => {
  running = false;
  return frames(1);
});
on("capture", async () => {
  await draw();
  await renderer!.device.queue.onSubmittedWorkDone();
  const snapshot = report();
  const blob = await new Promise<Blob>((accept, reject) =>
    canvas.toBlob((value) => (value ? accept(value) : reject(new Error("PNG capture failed"))), "image/png")
  );
  download(blob, `scgi-cornell-${snapshot.view}-${snapshot.frame}.png`);
  download(
    new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" }),
    `scgi-cornell-${snapshot.view}-${snapshot.frame}.json`
  );
});
on("export", () =>
  download(
    new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" }),
    "scgi-cornell-state.json"
  )
);
element("run").addEventListener(
  "click",
  () => {
    running = !running;
    availability();
  },
  { signal: events.signal }
);
element("dispose").addEventListener(
  "click",
  () => {
    void release().catch(console.error);
  },
  { signal: events.signal }
);
function togglePanel(): void {
  const hidden = element("panel").classList.toggle("hidden");
  element("pipeline-panel").classList.toggle("hidden", hidden);
  element("toggle-panel").textContent = hidden ? "显示面板 / H" : "隐藏面板 / H";
  element("toggle-panel").setAttribute("aria-expanded", String(!hidden));
}
element("toggle-panel").addEventListener("click", togglePanel, { signal: events.signal });
element("toggle-pipeline").addEventListener(
  "click",
  () => {
    const collapsed = element("pipeline-panel").classList.toggle("collapsed");
    element("toggle-pipeline").textContent = collapsed ? "+" : "−";
    element("toggle-pipeline").setAttribute("aria-expanded", String(!collapsed));
  },
  { signal: events.signal }
);
for (const field of element("settings").querySelectorAll<HTMLInputElement | HTMLSelectElement>(
  "input,select"
)) {
  field.addEventListener(
    "change",
    () => {
      if (field.id === "update-profile") {
        const all = field.value === "all-active";
        input("samples").value = String(all ? 2 : 16);
        input("updates").disabled = all;
      }
      settingsChanged(field.id);
    },
    { signal: events.signal }
  );
  if (field instanceof HTMLInputElement && field.type === "number") {
    field.addEventListener(
      "input",
      () => {
        clearTimeout(settingsTimer);
        setApplyState("等待输入", "pending");
        settingsTimer = window.setTimeout(() => settingsChanged(field.id), 350);
      },
      { signal: events.signal }
    );
  }
}
orbit.addEventListener("change", () => {
  cameraDirty = true;
});
window.addEventListener(
  "keydown",
  (event) => {
    if (
      event.code === "KeyH" &&
      !event.repeat &&
      !(event.target as HTMLElement)?.matches("input,select,textarea")
    )
      togglePanel();
  },
  { signal: events.signal }
);
window.addEventListener(
  "resize",
  () => {
    if (ready)
      void enqueue(async () => {
        resize();
        await frames(1);
      }).catch(fail);
  },
  { signal: events.signal }
);
window.addEventListener(
  "pagehide",
  () => {
    void release().catch(console.error);
  },
  { once: true, signal: events.signal }
);
const metricsTimer = window.setInterval(() => {
  if (!renderer || !initialized || disposed) return;
  const now = performance.now();
  submittedFps = ((renderer.frame_count - fpsFrame) * 1000) / (now - fpsTime);
  fpsFrame = renderer.frame_count;
  fpsTime = now;
  element("counter").textContent = `F${renderer.frame_count} / 累积 ${renderer.frame_count - baselineFrame}`;
  element("fps").textContent = `${submittedFps.toFixed(1)} FPS · ${canvas.width} × ${canvas.height}`;
  element("metrics").textContent = JSON.stringify(report(), null, 2);
}, 1000);
Object.assign(window, {
  __scgiCornell: {
    report,
    frames: (count: number) => enqueue(() => frames(count)),
    pause: () => {
      running = false;
      availability();
    },
    dispose: release
  }
});
input("updates").disabled = true;
startup = start();
void startup.catch(fail);
