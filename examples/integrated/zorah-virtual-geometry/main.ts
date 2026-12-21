import { ExampleDebugPanel } from "../../shared/debug-panel.ts";
import { resolveExampleRendererConfig } from "../../shared/example-config.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { framingFromBounds, mountLibraryPanel } from "../../shared/panel-runtime.ts";
import {
  DirectionalLight,
  FirstPersonControls,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  Scene
} from "../../../engine/src/index.ts";
import {
  loadAssetRelease,
  type AssetReleaseAttachment,
  type AssetReleaseScene
} from "../../../engine/src/assets.ts";
import { RangeIoTransport } from "../../../engine/src/assets/RangeIoTransport.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { zorahLoadingStatus } from "./loading-state.ts";

const query = new URLSearchParams(location.search);
if (query.get("rangeCache") === "opfs") {
  RangeIoTransport.configure({ cache: "opfs", cacheMatch: "/__zorah/shards/", cacheBytes: 8 * 1024 ** 3 });
}
const assetsParam = query.get("assets");
const assetBase = assetsParam && /^https?:\/\//u.test(assetsParam) ? new URL(assetsParam).origin + "/" : location.href;

const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const camera = new PerspectiveCamera({ fovDegrees: 45, near: 0.02, far: 2000 });
const scene = new Scene();
const loader = new ExampleLoadingScreen({ name: document.title, mode: "cooked", scene: () => scene });
const orbit = new OrbitControls(camera, canvas);
const fly = new FirstPersonControls(camera, canvas);
fly.enabled = true;
orbit.enabled = false;
fly.movementSpeed = 8;
fly.enableSpeedWheel = true;
orbit.minDistance = 0.5;
orbit.maxDistance = 200000;

const abort = new AbortController();
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const outputWidth = 1920;
const outputHeight = 1080;
const budgets = Object.freeze({
  loaderCpuMetadataBytes: 8 * GiB,
  sharedCpuMetadataBytes: 8 * GiB,
  queryCpuBytes: 4 * GiB,
  gpuMetadataBytes: 512 * MiB,
  geometryCapacityBytes: 4 * GiB,
  residentDescriptorBytes: 256 * MiB,
  bankBytes: GiB
});
const views = {
  overview: { label: "主体概览", position: [46, 6.45, 0.32], target: [38, 5.8, 0.53] },
  detail: { label: "近景细节", position: [40, 3, 7], target: [35, 5, 0] },
  travel: { label: "另一侧", position: [90, 48, -105], target: [18, 12, 0] }
} as const;
type ViewId = keyof typeof views;

let renderer: Renderer | undefined;
let panel: ExampleDebugPanel | undefined;
let rendererReady = false;
let source: AssetReleaseScene | undefined;
let attachment: AssetReleaseAttachment | undefined;
let activeView: ViewId = "overview";
let outputScale = 1;
let paused = false;
let attaching = false;
let attachmentMs = 0;
let pacing: ExampleFramePacing | undefined;
let frameId = 0;
let refreshTimer = 0;
let closed = false;
let failure: string | null = null;
let phase = "初始化 WebGPU";
let readBytes = 0;
let ranges = 0;
let cpuMs = 0;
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
  panel?.showError(failure);
  console.error(error);
}

function viewpoint(name: ViewId): void {
  activeView = name;
  const view = views[name];
  camera.position.set(view.position[0], view.position[1], view.position[2]);
  orbit.target.set(view.target[0], view.target[1], view.target[2]);
  camera.lookAt(orbit.target);
  camera.update();
  orbit.reset();
  fly.lookAt(orbit.target);
  fly.stop();
  renderer?.invalidateTemporalHistory();
  panel?.invalidate();
}
viewpoint("overview");

function resize(): void {
  if (!renderer || closed) return;
  renderer.resize(Math.round(outputWidth * outputScale), Math.round(outputHeight * outputScale));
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
    sse: renderer?.packed_visibility_sse_threshold ?? 4,
    cpuFrameMs: cpuMs,
    fetchedBytes: sourceEvidence?.fetchedBytes ?? readBytes,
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
    panel?.dispose();
    return teardown;
  })());
}

function buildPanel(): void {
  panel = new ExampleDebugPanel({
    title: "Zorah · Virtual Geometry",
    subtitle: "16.27 亿源面 / 默认 1920×1080 · SSE 4 / 双方向光"
  });
  const sceneFolder = panel.group("场景", "Zorah 虚拟几何流式加载", true);
  panel.bind(sceneFolder, {
    label: "导航模式",
    read: () => (orbit.enabled ? "orbit" : "fly"),
    write: (v) => {
      orbit.enabled = v === "orbit";
      fly.enabled = !orbit.enabled;
      if (fly.enabled) fly.lookAt(orbit.target);
      else orbit.reset();
    },
    options: { options: { 自由漫游: "fly", 环绕观察: "orbit" } }
  });
  panel.bind(sceneFolder, {
    label: "输出分辨率比例",
    read: () => String(outputScale),
    write: (v) => {
      outputScale = Number(v);
      resize();
    },
    options: { options: { "50%": "0.5", "75%": "0.75", "100%": "1" } }
  });
  panel.action(sceneFolder, "暂停 / 继续渲染", () => {
    paused = !paused;
    refresh();
  });
  panel.action(sceneFolder, "释放并重新加载", async () => {
    await detachDirectory();
    await attachDirectory();
  });
  panel.action(sceneFolder, "导出运行状态 JSON", () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(report(), null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "zorah-streaming.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  const capFolder = panel.group("性能", "流式加载与容量", true);
  const capNote = panel.note(capFolder, "等待场景目录…");
  panel.onRefresh(
    () => {
      const gpuText =
        rendererReady && !closed ? size(geometryProductGpuBudgetEvidence(renderer!.device).totalBytes) : "等待 GPU";
      const cpuText = source
        ? `${size(source.evidence().geometryMetadataBytes)} 元数据 / ${size(source.evidence().modelDirectoryBytes)} 目录`
        : "等待工作集";
      capNote.textContent = [
        `Render ${cpuMs.toFixed(1)} ms · Payload ${size(readBytes)} · 挂接 ${attachmentMs.toFixed(0)} ms`,
        `目录 ${attachment?.placements ?? 0}/${source?.product.placements ?? 0} 实例 · ${attachment?.cells ?? 0} cell`,
        `GPU 几何 ${gpuText} · CPU ${cpuText}`
      ].join("\n");
    },
    { folder: capFolder, intervalMs: 500 }
  );

  mountLibraryPanel({
    id: "zorah-virtual-geometry",
    panel,
    renderer: () => renderer,
    scene: () => scene,
    camera,
    controls: () => (orbit.enabled ? orbit : fly),
    canvas,
    modules: [],
    physicalSky: false,
    nativeBaseline: true,
    cameraPresets: {
      label: "机位",
      choices: (Object.keys(views) as ViewId[]).map((id) => ({ value: id, label: views[id].label })),
      read: () => activeView,
      write: (id) => viewpoint(id as ViewId)
    },
    resetCamera: () => viewpoint("overview"),
    release: async () => {
      await close();
    },
    report,
    framing: () => framingFromBounds(source?.product.bounds),
    toneMapping: "neutral"
  });
  panel.setEnabled(true);
}

async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("浏览器没有启用 WebGPU。");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU 画布。");
  renderer = new Renderer(
    resolveExampleRendererConfig(
      {
        preset: "minimal",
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
      },
      query
    )
  );
  renderer.pixel_ratio = 1;
  renderer.shadowVisibilityEnabled = false;
  renderer.packed_visibility_sse_threshold = 4;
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
      const at = performance.now();
      const before = renderer.frame_count;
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
  buildPanel();
}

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
    observeFrames(listener: () => void) {
      if (!renderer) throw new Error("Renderer has not been created");
      const owner = renderer;
      owner.onFrameFinished.add(listener);
      return () => owner.onFrameFinished.remove(listener);
    }
  }
});
void start().catch(fail);
