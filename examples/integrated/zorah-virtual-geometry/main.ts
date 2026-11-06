import {
  DirectionalLight,
  FirstPersonControls,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  type RenderDebugViewName
} from "../../../engine/src/index.ts";
import { loadAssetRelease } from "../../../engine/src/assets.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { ExampleFramePacing } from "../../shared/frame-pacing.ts";
import { PANEL } from "./panel.ts";
import { STREAMING_SETTINGS, ZorahStreaming, type StreamIndex } from "./streaming.ts";

const ui = new ExampleControls(PANEL);
const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const camera = new PerspectiveCamera({ fovDegrees: 55, near: 0.1, far: 200000 });
const scene = new Scene();
const orbit = new OrbitControls(camera, canvas);
const fly = new FirstPersonControls(camera, canvas);
fly.enabled = false;
fly.movementSpeed = 8;
fly.enableSpeedWheel = true;
orbit.minDistance = 0.5;
orbit.maxDistance = 200000;
const abort = new AbortController();
const MiB = 1024 ** 2,
  GiB = 1024 ** 3;
const budgets = Object.freeze({
  loaderCpuMetadataBytes: 4 * GiB,
  sharedCpuMetadataBytes: GiB,
  queryCpuBytes: 2 * GiB,
  gpuMetadataBytes: 512 * MiB,
  geometryCapacityBytes: 4 * GiB,
  bankBytes: GiB
});
const views = {
  overview: { position: [90, 48, -105], target: [18, 12, 0] },
  detail: { position: [26, 5, -18], target: [18, 5, 0] },
  travel: { position: [-72, 22, 55], target: [8, 10, 0] }
};
let renderer: Renderer | undefined;
let rendererReady = false;
let streaming: ZorahStreaming | undefined;
let pacing: ExampleFramePacing | undefined;
let frameId = 0,
  planAt = 0,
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
  if (closed) return;
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  setPhase("加载失败 · 查看明确错误和导出状态");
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
  planAt = 0;
}
viewpoint("overview");
function resize(): void {
  if (!renderer || closed) return;
  const scale = Number(ui.value("output-scale"));
  renderer.resize(Math.max(1, Math.round(innerWidth * scale)), Math.max(1, Math.round(innerHeight * scale)));
  camera.aspect = innerWidth / Math.max(1, innerHeight);
  camera.update();
  orbit.updateViewportSize();
}
function report() {
  const sourceEvidence = streaming?.source.evidence();
  return {
    schema: "zorah-virtual-geometry-streaming-v1",
    phase,
    failure,
    closed,
    budgets,
    loadingPolicy: STREAMING_SETTINGS,
    releaseId: streaming?.index.releaseId,
    packageBytes: streaming?.index.packageBytes,
    totalPlacements: streaming?.index.placements,
    sourceTriangles: streaming?.index.sourceTriangles,
    camera: { position: [camera.position.x, camera.position.y, camera.position.z] },
    cpuFrameMs: cpuMs,
    fetchedBytes: sourceEvidence?.fetchedBytes ?? readBytes,
    completedRanges: ranges,
    frame: rendererReady ? renderer?.frame_count : 0,
    activation: streaming
      ? {
          blocks: streaming.active.size,
          totalBlocks: streaming.index.parts.length,
          remainingBlocks: streaming.index.parts.length - streaming.active.size,
          totalModels: streaming.index.models.length,
          loadingBlock: streaming.loadingBlock,
          failure: streaming.failure,
          paused: streaming.paused,
          source: sourceEvidence,
          visibleBlocks: streaming.visible,
          deferredBlocks: streaming.deferred,
          preparing: streaming.preparing,
          lastPreparationMs: streaming.lastPreparationMs,
          lastActivationMs: streaming.lastActivationMs
        }
      : null,
    geometryGpu: rendererReady && !closed ? geometryProductGpuBudgetEvidence(renderer!.device) : null,
    publication: renderer?.sourcePublicationEvidence(),
    streaming: renderer?.geometryStreamingEvidence(scene),
    refinement: renderer?.sceneRefinementEvidence(scene),
    resolution: renderer?.resolutionEvidence(),
    memory: rendererReady && !closed ? renderer?.memoryEvidence() : null,
    effects: renderer
      ? {
          vsm: renderer.shadowVisibilityEnabled,
          ao: renderer.ambientOcclusionSettings.enabled,
          sssr: renderer.screenSpaceReflectionsSettings.enabled,
          gi: renderer.surfelGiSettings.enabled,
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
  if (closed || !streaming || failure) return;
  if (streaming.failure) {
    fail(streaming.failure);
    return;
  }
  if (streaming.paused) setPhase("区域激活已暂停 · 已有画面继续渲染");
  else if (streaming.preparing) setPhase(`准备新增区域 · 已激活 ${streaming.active.size} 块`);
  else if (streaming.loadingBlock !== null) setPhase(`读取视角工作集 · 已激活 ${streaming.active.size} 块`);
  else setPhase(`视角工作集就绪 · ${streaming.active.size} 块 · 几何页继续按需细化`);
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
    surfelGi: { enabled: false },
    renderScale: 1,
    geometryProducts: {
      metadataBytes: budgets.gpuMetadataBytes,
      cpuMetadataBytes: budgets.sharedCpuMetadataBytes,
      residency: {
        requestedProfile: "HighEnd",
        configuredCapacityBytes: budgets.geometryCapacityBytes,
        configuredBankBytes: budgets.bankBytes,
        initialBankBytes: 16 * MiB,
        queryCpuBytes: budgets.queryCpuBytes
      }
    }
  });
  renderer.fsr3_enabled = false;
  renderer.pixel_ratio = 1;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.packed_visibility_sse_threshold = Number(ui.value("sse"));
  await renderer.initialize({ context });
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
  const response = await fetch("/__zorah/stream-index.json", { signal: abort.signal });
  if (!response.ok) throw new Error("空间目录不可用，请运行 npm run prepare:zorah。");
  if (!response.headers.get("content-type")?.includes("application/json"))
    throw new Error("资源服务返回网页，请加载 Zorah 资源路由。");
  const index: StreamIndex = await response.json();
  const source = await loadAssetRelease(
    new URL("/__zorah/release.json", location.href).href,
    abort.signal,
    (event) => {
      readBytes += event.bytes;
      ranges += event.ranges;
    },
    { geometryMetadataBytes: budgets.loaderCpuMetadataBytes }
  );
  if (
    index.schema !== "zorah-stream-index-v1" ||
    index.releaseId !== source.release.root.releaseId ||
    index.placements !== source.product.placements ||
    index.parts.reduce((n, part) => n + part.count, 0) !== index.placements
  ) {
    await source.close();
    throw new Error("空间目录与发布包不一致。");
  }
  streaming = new ZorahStreaming(index, source, scene, renderer);
  pacing = new ExampleFramePacing(
    "interactive",
    (delta) => {
      if (orbit.enabled) orbit.update(delta);
      else fly.update(delta);
      camera.update();
      if (performance.now() - planAt > STREAMING_SETTINGS.planningIntervalMs) {
        streaming?.update(camera);
        planAt = performance.now();
      }
    },
    (_now, delta) => {
      if (!renderer || closed || failure) return false;
      const at = performance.now(),
        before = renderer.frame_count;
      renderer.render(scene, camera, delta);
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
  ui.panel.setEnabled(true);
}
async function close(): Promise<unknown> {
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
    await streaming?.close();
    if (renderer) {
      await renderer.device.queue.onSubmittedWorkDone();
      teardown = {
        publication: renderer.sourcePublicationEvidence(),
        geometry: geometryProductGpuBudgetEvidence(renderer.device)
      };
      renderer.destroy();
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
  if (streaming?.paused) streaming.resume();
  else streaming?.pause();
  refresh();
});
ui.onAction("reload", async () => {
  await streaming?.clear();
  streaming?.resume();
  planAt = 0;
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
ui.metric("read", "Read", () => size(streaming?.source.release.evidence().fetchedBytes ?? readBytes));
ui.status("activation", "加载与容量", () =>
  streaming
    ? `目录块 ${streaming.active.size} / ${streaming.index.parts.length}；模型 ${streaming.source.evidence().models} / ${streaming.index.models.length}；实例 ${streaming.source.evidence().instances} / ${streaming.index.placements}`
    : "等待场景目录"
);
ui.status(
  "capacities",
  "加载与容量",
  () => "几何页上限 4 GiB（设备协商）；GPU 元数据 512 MiB；CPU 源描述 4 GiB，共享描述 1 GiB，查询 2 GiB。"
);
ui.status("allocated", "加载与容量", () =>
  rendererReady && !closed
    ? `GPU 几何分配 ${size(geometryProductGpuBudgetEvidence(renderer!.device).totalBytes)}；有效页面与排队请求见导出状态。`
    : "等待 GPU"
);
ui.status("working-set", "加载与容量", () =>
  streaming
    ? `视锥内 ${streaming.visible} 块；非当前工作集 ${streaming.deferred} 块；源描述估算 ${size(streaming.metadataBytes)}。`
    : "等待工作集"
);
ui.status("preparation", "加载与容量", () =>
  streaming
    ? `最近批次读取/激活 ${streaming.lastActivationMs.toFixed(0)} ms；准备/发布 ${streaming.lastPreparationMs.toFixed(0)} ms（异步耗时，非主线程占用）。`
    : "等待首批"
);
ui.status(
  "completeness",
  "加载与容量",
  () =>
    "完整目录可访问。可见区域优先，附近 32 单位预取；离开区域短暂保留。几何页按视角细化，不要求启动激活全部实例。Render call 仅统计同步渲染调用。"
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
    report, viewpoint, close, clear: () => streaming?.clear(), resume: () => streaming?.resume(),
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
