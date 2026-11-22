import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel, framingFromBounds } from "../../shared/panel-runtime.ts";
import {
  DirectionalLight,
  FirstPersonControls,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  type RenderDebugViewName
} from "../../../engine/src/index.ts";
import {
  loadAssetRelease,
  type AssetReleaseScene,
  type AssetReleaseAttachment
} from "../../../engine/src/assets.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { RangeIoTransport } from "../../../engine/src/assets/RangeIoTransport.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { PANEL } from "./panel.ts";
import { zorahLoadingStatus } from "./loading-state.ts";

// ?rangeCache=opfs keeps fetched shard ranges in origin-private storage
// (bounded, content-addressed shard paths only) so a later visit reads them
// from the local SSD profile instead of the network/dev server.
if (new URLSearchParams(location.search).get("rangeCache") === "opfs") {
  RangeIoTransport.configure({ cache: "opfs", cacheMatch: "/__zorah/shards/", cacheBytes: 8 * 1024 ** 3 });
}

// ?assets=<origin> loads the release from a separate local asset server
// (examples/lib/fast-asset-server.mjs) instead of this dev server.
const assetsParam = new URLSearchParams(location.search).get("assets");
const assetBase = assetsParam && /^https?:\/\//u.test(assetsParam) ? new URL(assetsParam).origin + "/" : location.href;

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "cooked",
  scene: () => scene
});
const ui = new ExampleControls(PANEL);
const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const camera = new PerspectiveCamera({ fovDegrees: 45, near: 0.02, far: 2000 });
const scene = new Scene();
const orbit = new OrbitControls(camera, canvas);
const fly = new FirstPersonControls(camera, canvas);
fly.enabled = true;
orbit.enabled = false;
fly.movementSpeed = 8;
fly.enableSpeedWheel = true;
orbit.minDistance = 0.5;
orbit.maxDistance = 200000;
const abort = new AbortController();
const MiB = 1024 ** 2,
  GiB = 1024 ** 3;
const outputWidth = 1920,
  outputHeight = 1080;
const budgets = Object.freeze({
  loaderCpuMetadataBytes: 8 * GiB,
  sharedCpuMetadataBytes: 8 * GiB,
  queryCpuBytes: 4 * GiB,
  gpuMetadataBytes: 512 * MiB,
  // Four banks use a 30-bit byte offset in the shared render/query ABI.
  geometryCapacityBytes: 4 * GiB,
  residentDescriptorBytes: 256 * MiB,
  bankBytes: GiB
});
const views = {
  overview: { position: [46, 6.45, 0.32], target: [38, 5.8, 0.53] },
  detail: { position: [40, 3, 7], target: [35, 5, 0] },
  travel: { position: [90, 48, -105], target: [18, 12, 0] }
};
let renderer: Renderer | undefined;
let rendererReady = false;
let source: AssetReleaseScene | undefined;
let attachment: AssetReleaseAttachment | undefined;
let paused = false;
let attaching = false;
let attachmentMs = 0;
let pacing: ExampleFramePacing | undefined;
let frameId = 0,
  refreshTimer = 0;
let closed = false;
let failure: string | null = null;
let phase = "初始化 WebGPU";
let readBytes = 0,
  ranges = 0,
  cpuMs = 0;
let closing: Promise<unknown> | undefined;
let teardown: unknown = null;
const gpuErrors: string[] = [];
const size = (bytes: number) =>
  bytes >= GiB ? `${(bytes / GiB).toFixed(2)} GiB` : `${(bytes / MiB).toFixed(1)} MiB`;
function setPhase(text: string): void {
  phase = text;
  document.getElementById("phase")!.textContent = text;
}
function fail(error: unknown): void {
  loader.fail(error);
  if (closed) return;
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  const output = document.getElementById("phase")!;
  output.classList.add("failed");
  output.setAttribute("role", "alert");
  setPhase(`渲染已停止 · ${failure.split("\n")[0]}`);
  ui.text("error", failure);
  console.error(error);
}
function viewpoint(name: keyof typeof views): void {
  const view = views[name];
  camera.position.set(view.position[0]!, view.position[1]!, view.position[2]!);
  orbit.target.set(view.target[0]!, view.target[1]!, view.target[2]!);
  camera.lookAt(orbit.target);
  camera.update();
  orbit.reset();
  fly.lookAt(orbit.target);
  fly.stop();
  renderer?.invalidateTemporalHistory();
}
viewpoint("overview");
function resize(): void {
  if (!renderer || closed) return;
  const scale = Number(ui.value("output-scale"));
  renderer.resize(Math.round(outputWidth * scale), Math.round(outputHeight * scale));
  camera.aspect = outputWidth / outputHeight;
  camera.update();
  orbit.updateViewportSize();
}
function report() {
  const sourceEvidence = source?.evidence();
  return {
    schema: "zorah-virtual-geometry-streaming-v1",
    adapter: rendererReady ? renderer?.adapter_info : null,
    phase,
    failure,
    closed,
    budgets,
    loadingPolicy: "complete-persistent-coarse-gpu-detail-page-demand",
    releaseId: source?.release.root.releaseId,
    totalPlacements: source?.product.placements,
    sourceTriangles: source?.product.sourceTriangles,
    camera: {
      position: [camera.position.x, camera.position.y, camera.position.z],
      worldMatrix: Array.from(camera.worldMatrix),
      viewProjectionMatrix: Array.from(camera.viewProjectionMatrix),
      near: camera.near,
      fovDegrees: camera.fovDegrees
    },
    sse: renderer?.packed_visibility_sse_threshold ?? Number(ui.value("sse")),
    cpuFrameMs: cpuMs,
    fetchedBytes: sourceEvidence?.fetchedBytes ?? readBytes,
    // Access events include Worker geometry reads. Release.fetchedBytes tracks
    // locator/metadata reads only; keep both scopes explicit.
    observedAssetBytes: readBytes,
    completedRanges: ranges,
    frame: rendererReady ? renderer?.frame_count : 0,
    activation: source
      ? {
          attachedCells: attachment?.cells ?? 0,
          totalCells: source.product.cellCount,
          totalModels: source.product.models.length,
          paused,
          attaching,
          attachmentMs,
          source: sourceEvidence
        }
      : null,
    geometryGpu: rendererReady && !closed ? geometryProductGpuBudgetEvidence(renderer!.device) : null,
    publication: renderer?.sourcePublicationEvidence(),
    streaming: renderer?.geometryStreamingEvidence(scene),
    rangeIo: RangeIoTransport.shared()?.evidence() ?? null,
    refinement: renderer?.sceneRefinementEvidence(scene),
    resolution: renderer?.resolutionEvidence(),
    memory: rendererReady && !closed ? renderer?.memoryEvidence() : null,
    effects: renderer
      ? {
          vsm: renderer.shadowVisibilityEnabled,
          ao: renderer.ambientOcclusionSettings.enabled,
          sssr: renderer.screenSpaceReflectionsSettings.enabled,
          gi: renderer.globalIlluminationSettings.enabled,
          fsr3: renderer.fsr3_enabled,
          jitter: renderer.temporal_jitter_enabled,
          bloom: renderer.bloom_enabled
        }
      : null,
    gpuErrors: [...gpuErrors],
    teardown
  };
}
function refresh(): void {
  if (closed || !source || failure) return;
  const world = renderer?.sourcePublicationEvidence()?.worlds[0];
  // Polled every second, also while the camera moves: use the cheap status,
  // not the complete evidence (which scans every resident page).
  const streaming = renderer?.geometryStreamingStatus(scene);
  const refinement = renderer?.sceneRefinementEvidence(scene);
  if (refinement?.phase === "failed" || world?.error || streaming?.lastError) {
    fail(refinement?.error ?? world?.error ?? streaming?.lastError);
    return;
  }
  setPhase(
    zorahLoadingStatus({
      paused,
      attaching,
      pendingModels: world?.coarseCoverageKnown ? world.pendingModels : null,
      pendingPages: streaming?.pending ?? 0,
      stagedPages: streaming?.staged ?? 0,
      refinementPhase: refinement?.phase ?? null,
      error: null
    })
  );
}
const submitted = () => pacing?.submitted(performance.now());
const wake = () => {
  try {
    pacing?.ready(performance.now());
  } catch (error) {
    fail(error);
  }
};
async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("浏览器没有启用 WebGPU。");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU 画布。");
  renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    renderScale: 1,
    geometryProducts: {
      metadataBytes: budgets.gpuMetadataBytes,
      cpuMetadataBytes: budgets.sharedCpuMetadataBytes,
      residency: {
        requestedProfile: "HighEnd",
        configuredCapacityBytes: budgets.geometryCapacityBytes,
        configuredBankBytes: budgets.bankBytes,
        configuredResidentDescriptorBytes: budgets.residentDescriptorBytes,
        initialBankBytes: 16 * MiB,
        queryCpuBytes: budgets.queryCpuBytes
      }
    }
  });
  renderer.fsr3_enabled = false;
  renderer.pixel_ratio = 1;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.shadowVisibilityEnabled = false;
  renderer.packed_visibility_sse_threshold = Number(ui.value("sse"));
  await loader.initialize(renderer, { context });
  rendererReady = true;
  renderer.setToneMapping("neutral");
  renderer.device.addEventListener("uncapturederror", (event) => {
    if (gpuErrors.length < 32) gpuErrors.push(event.error.message);
    fail(event.error);
  });
  void renderer.device.lost.then((info) => {
    if (!closed) fail(`GPU 设备丢失：${info.message}`);
  });
  resize();
  for (const [position, intensity] of [
    [[45, 90, -25], 2.5],
    [[-50, 15, 40], 0.7]
  ] as const) {
    const light = new DirectionalLight();
    light.intensity = intensity;
    light.casts_shadow = false;
    light.position.set(position[0], position[1], position[2]);
    light.lookAt({ x: 0, y: 0, z: 0 });
    scene.add(light);
  }
  setPhase("读取场景目录");
  source = await loader.task("assets", "读取并核验完整场景目录", () =>
    loadAssetRelease(
      new URL("/__zorah/release.json", assetBase).href,
      abort.signal,
      (event) => {
        readBytes += event.bytes;
        ranges += event.ranges;
      },
      { geometryMetadataBytes: budgets.loaderCpuMetadataBytes, locatorCacheBytes: 64 * MiB, rangeConcurrency: 8 }
    )
  );
  await attachDirectory();
  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      if (orbit.enabled) orbit.update(delta);
      else fly.update(delta);
      camera.update();
    },
    (_now, delta) => {
      if (!renderer || closed || failure || paused) return false;
      const at = performance.now(),
        before = renderer.frame_count;
      if (allowPanelFrame(renderer)) renderer.render(scene, camera, delta);
      cpuMs = cpuMs * 0.9 + (performance.now() - at) * 0.1;
      return renderer.frame_count > before;
    }
  );
  renderer.onFrameFinished.add(submitted);
  renderer.onFrameAvailable.add(wake);
  const animate = (now: number) => {
    if (closed) return;
    try {
      pacing?.raf(now);
    } catch (error) {
      fail(error);
    }
    frameId = requestAnimationFrame(animate);
  };
  frameId = requestAnimationFrame(animate);
  refreshTimer = window.setInterval(refresh, 1000);
  observeRendererControls(ui, () => renderer);
  mountLibraryPanel({
    id: "zorah-virtual-geometry",
    panel: ui.panel,
    ui,
    renderer: () => renderer,
    scene: () => scene,
    camera,
    controls: () => (orbit.enabled ? orbit : fly),
    canvas,
    modules: [],
    physicalSky: false,
    nativeBaseline: true,
    resetCamera: () => viewpoint("overview"),
    release: async () => {
      await close();
    },
    report: report,

    framing: () => framingFromBounds(source?.product.bounds),
    toneMapping: "neutral"
  });
  ui.panel.setEnabled(true);
}
async function attachDirectory(): Promise<void> {
  if (!source || attachment || attaching || closed) return;
  attaching = true;
  const at = performance.now();
  try {
    const owner = source;
    attachment = await loader.task("geometry", "挂接完整场景目录与粗层", () =>
      owner.attach(scene, abort.signal)
    );
  } finally {
    attaching = false;
    attachmentMs = performance.now() - at;
  }
  refresh();
}
async function detachDirectory(): Promise<void> {
  attachment?.detach();
  attachment = undefined;
  await renderer?.releaseScene(scene);
}
async function close(): Promise<unknown> {
  loader.cancel();
  if (closing) return closing;
  closed = true;
  abort.abort();
  cancelAnimationFrame(frameId);
  clearInterval(refreshTimer);
  pacing?.dispose();
  orbit.dispose();
  fly.dispose();
  renderer?.onFrameFinished.remove(submitted);
  renderer?.onFrameAvailable.remove(wake);
  return (closing = (async () => {
    attachment?.detach();
    attachment = undefined;
    await renderer?.releaseScene(scene);
    await source?.close();
    if (renderer) {
      const device = renderer.device;
      await device.queue.onSubmittedWorkDone();
      const publication = renderer.sourcePublicationEvidence();
      const geometry = geometryProductGpuBudgetEvidence(device);
      renderer.destroy();
      teardown = {
        publication,
        geometry,
        afterDestroy: geometryProductGpuBudgetEvidence(device)
      };
    }
    ui.dispose();
    return teardown;
  })());
}
for (const name of Object.keys(views) as (keyof typeof views)[]) ui.onAction(name, () => viewpoint(name));
ui.onChange("navigation", () => {
  orbit.enabled = ui.value("navigation") === "orbit";
  fly.enabled = !orbit.enabled;
  if (fly.enabled) fly.lookAt(orbit.target);
  else orbit.reset();
});
ui.onChange("debug-view", () => {
  if (renderer) renderer.render_debug_view = ui.value("debug-view") as RenderDebugViewName;
});
ui.onChange("sse", () => {
  if (renderer) renderer.packed_visibility_sse_threshold = Number(ui.value("sse"));
});
ui.onChange("exposure", () => renderer?.setFixedExposure(Number(ui.value("exposure"))));
ui.onChange("output-scale", resize);
ui.onAction("fullscreen", async () => {
  if (document.fullscreenElement) await document.exitFullscreen();
  else await document.documentElement.requestFullscreen();
});
ui.onAction("pause", () => {
  paused = !paused;
  refresh();
});
ui.onAction("reload", async () => {
  await detachDirectory();
  await attachDirectory();
});
ui.onAction("export", () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" })
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "zorah-streaming.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
ui.metric("cpu", "Render call", () => `${cpuMs.toFixed(1)} ms`);
ui.metric("read", "Payload read", () => size(readBytes));
ui.status("activation", "加载与容量", () =>
  source
    ? `完整目录 ${attachment?.placements ?? 0} / ${source.product.placements} 实例；${source.product.models.length} 模型身份；${attachment?.cells ?? 0} cell`
    : "等待场景目录"
);
ui.status(
  "capacities",
  "加载与容量",
  () =>
    "几何页峰值上限 4 GiB（当前地址格式）；描述符 256 MiB，GPU 元数据 512 MiB；CPU 源描述 8 GiB，共享描述 8 GiB，查询 4 GiB。"
);
ui.status(
  "actual-settings",
  "加载与容量",
  () =>
    `实际误差 SSE ${renderer?.packed_visibility_sse_threshold ?? ui.value("sse")} px；输出 ${renderer?.resolutionEvidence().output.join("×") ?? "等待初始化"}。目录完整与当前画面完整分别检查。`
);
ui.status("allocated", "加载与容量", () =>
  rendererReady && !closed
    ? `GPU 几何分配 ${size(geometryProductGpuBudgetEvidence(renderer!.device).totalBytes)}；有效页面与排队请求见导出状态。`
    : "等待 GPU"
);
ui.status("working-set", "加载与容量", () =>
  source
    ? `CPU 几何描述 ${size(source.evidence().geometryMetadataBytes)}；轻量模型目录 ${size(source.evidence().modelDirectoryBytes)}。`
    : "等待工作集"
);
ui.status(
  "preparation",
  "加载与容量",
  () => `完整轻目录挂接 ${attachmentMs.toFixed(0)} ms（异步耗时）；模型与页准备由引擎管理。`
);
ui.status(
  "completeness",
  "加载与容量",
  () =>
    "16988 个原始节点（含山体），场景成员持续完整。完整粗层持续保留；GPU 需求驱动细节页面驻留。Render call 只统计同步渲染调用。点击画面后鼠标转向、WASD 移动、Shift 加速、Q/E 升降、Esc 释放鼠标。"
);
window.addEventListener("resize", resize);
document.addEventListener("visibilitychange", () =>
  pacing?.setVisible(document.visibilityState === "visible")
);
window.addEventListener("pagehide", () => {
  void close().catch(console.error);
});
Object.assign(window, {
  __zorah: {
    report,
    viewpoint,
    close,
    clear: detachDirectory,
    resume: attachDirectory,
    // Actual frame submission events, without polling resource diagnostics.
    observeFrames(listener: () => void) {
      if (!renderer) throw new Error("Renderer has not been created");
      const owner = renderer;
      owner.onFrameFinished.add(listener);
      return () => owner.onFrameFinished.remove(listener);
    }
  }
});
void start().catch(fail);
