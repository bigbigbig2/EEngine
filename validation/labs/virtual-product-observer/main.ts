import { WebCookBudgetLedger } from "../../../engine/src/assets/web-cook/WebCookBudget.ts";
import { prepareRendererProfile } from "../../../engine/src/devtools/index.ts";
import {
  DirectionalLight,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  loadModel as openModel,
  type ModelAsset,
  type ModelInstance
} from "../../../engine/src/index.ts";
import {
  createDefaultWebCookWorker,
  webCookCatalogSceneFraming,
  resolveWebCookRuntimeProfile,
  loadAssetRelease,
  type AssetReleaseScene
} from "../../../engine/src/assets.ts";
import { createValidationController, type ValidationController } from "../../harness/browser.ts";
import {
  attachGpuErrorCollection,
  probeWebGpu2026Surface,
  snapshotAdapterInfo,
  snapshotGpuFeatures,
  snapshotGpuLimits
} from "../../harness/browser.ts";
import dungeonSourceUrl from "../../../examples/assets/three/rendering-lab/dungeon_warkarma.glb?url";
import { validationImageKernels } from "../../harness/image-kernels.ts";

const DEFAULT_WEB = dungeonSourceUrl;
const DEFAULT_OFFLINE = "/assets/texture-dungeon/cooked/release.json";
type SourceKind = "web" | "offline";
type ReadbackEvidence = {
  readonly width: number;
  readonly height: number;
  readonly litPixels: number;
  readonly sample: readonly number[];
};

const canvas = document.querySelector<HTMLCanvasElement>("#output")!;
const sourceKind = document.querySelector<HTMLSelectElement>("#sourceKind")!;
const profile = document.querySelector<HTMLSelectElement>("#profile")!;
const sourceUrl = document.querySelector<HTMLInputElement>("#sourceUrl")!;
const sourceFile = document.querySelector<HTMLInputElement>("#sourceFile")!;
const statusElement = document.querySelector<HTMLElement>("#status")!;
const metricsElement = document.querySelector<HTMLElement>("#metrics")!;
const detailElement = document.querySelector<HTMLElement>("#detail")!;
const loadButton = document.querySelector<HTMLButtonElement>("#load")!;
const cancelButton = document.querySelector<HTMLButtonElement>("#cancel")!;
const replaceButton = document.querySelector<HTMLButtonElement>("#replace")!;
const breakButton = document.querySelector<HTMLButtonElement>("#breakSource")!;
const closeButton = document.querySelector<HTMLButtonElement>("#cameraClose")!;
const cutButton = document.querySelector<HTMLButtonElement>("#cameraCut")!;
const lossButton = document.querySelector<HTMLButtonElement>("#deviceLoss")!;
const recoverButton = document.querySelector<HTMLButtonElement>("#recover")!;

let renderer: Renderer | undefined;
let scene: Scene | undefined;
let camera: PerspectiveCamera | undefined;
let controls: OrbitControls | undefined;
let asset: AssetReleaseScene | undefined;
const activeCells: string[] = [];
let model: ModelAsset | undefined;
let instance: ModelInstance | undefined;
let fit = { center: [0, 0, 0] as [number, number, number], radius: 5 };
let catalog: import("../../../engine/src/assets.ts").WebCookSceneCatalogSnapshot | undefined;
let abortController: AbortController | undefined;
let localUrl: string | undefined;
let operation = 0;
let intentionallyLost = false;
let disposed = false;
let gpuCollector: ReturnType<typeof attachGpuErrorCollection> | undefined;
const cookBudget = new WebCookBudgetLedger({
  maxActiveSessions: 2,
  maxSourceBytes: 512 * 1024 * 1024,
  maxWasmBytes: 64 * 1024 * 1024,
  maxOutputBytes: 128 * 1024 * 1024
});
const query = new URLSearchParams(window.location.search);
const runnerMode = query.has("runId");
const controller: ValidationController | undefined = runnerMode
  ? createValidationController(
      { caseId: "virtual-product-observer", workloadId: "virtual-product-observer-v1" },
      disposeCase
    )
  : undefined;
const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

function setStatus(value: string): void {
  statusElement.textContent = value;
}
function number(value: number | undefined): string {
  return value === undefined ? "-" : value.toLocaleString();
}
function sourceEvidence(): Record<string, unknown> {
  return {
    sourceKind: sourceKind.value,
    catalog: catalog ?? null,
    release: asset?.evidence() ?? null,
    content: model
      ? {
          nodes: model.definition.nodes.length,
          primitives: model.definition.primitives.length,
          materials: model.definition.materials.length
        }
      : null,
    publication: renderer?.sourcePublicationEvidence() ?? null,
    preparation: scene ? renderer?.scenePreparation(scene) : null,
    streaming: scene ? renderer?.geometryStreamingEvidence(scene) : null
  };
}
function updateView(): void {
  const evidence = sourceEvidence();
  metricsElement.textContent = `Models: ${asset?.evidence().models ?? (model ? 1 : 0)}; source primitives: ${asset?.product.source.primitives ?? model?.definition.primitives.length ?? 0}`;
  detailElement.textContent = JSON.stringify(evidence, null, 2);
}

async function ensureRenderer(): Promise<void> {
  if (renderer) return;
  if (!globalThis.isSecureContext || !navigator.gpu)
    throw new Error("WebGPU requires a secure context and navigator.gpu");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("WebGPU canvas context is unavailable");
  const configure = context.configure.bind(context);
  Object.defineProperty(context, "configure", {
    configurable: true,
    value: (config: GPUCanvasConfiguration) =>
      configure({
        ...config,
        usage: (config.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC
      })
  });
  renderer = new Renderer({
    imageTextureKernels: await validationImageKernels(),
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: false,
    screenSpaceReflections: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });
  await renderer.initialize({ context });
  renderer.devtools.selectProfile(
    prepareRendererProfile(renderer.devtools, { mode: "live", timestampEveryAttempts: 1, vsmHeaders: true })
  );
  renderer.devtools.setMode("live");
  gpuCollector?.remove();
  if (controller)
    gpuCollector = attachGpuErrorCollection(renderer.device, controller, () => intentionallyLost || disposed);
  if (controller) {
    const adapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
    controller.addEvidence("capability", {
      adapter: adapter
        ? {
            info: snapshotAdapterInfo(adapter.info),
            features: snapshotGpuFeatures(adapter.features),
            limits: snapshotGpuLimits(adapter.limits)
          }
        : null,
      renderer: renderer.capabilities,
      surface: await probeWebGpu2026Surface(navigator.gpu, renderer.device)
    });
  }
  resize();
}
function resize(): void {
  if (!renderer || !camera) return;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.floor(rect.width));
  const height = Math.max(1, Math.floor(rect.height));
  canvas.width = width;
  canvas.height = height;
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}
async function releaseScene(): Promise<void> {
  controls?.dispose();
  controls = undefined;
  if (asset) for (const key of activeCells) asset.deactivateCell(key);
  activeCells.length = 0;
  if (renderer && scene) await renderer.releaseScene(scene);
  if (instance) {
    scene?.remove(instance);
    instance.dispose();
    instance = undefined;
  }
  model?.release();
  model = undefined;
  scene = undefined;
  camera = undefined;
  catalog = undefined;
  await asset?.close();
  asset = undefined;
  updateView();
}
async function loadModel(): Promise<void> {
  const ticket = ++operation;
  abortController?.abort(new Error("superseded by a new load"));
  abortController = new AbortController();
  await releaseScene();
  await ensureRenderer();
  setStatus("opening source and publishing Product...");
  try {
    const selected = sourceKind.value as SourceKind;
    const file = sourceFile.files?.[0];
    if (selected === "offline" && file)
      throw new Error("Offline File/Blob requires an explicit release.json URL");
    if (localUrl) URL.revokeObjectURL(localUrl);
    localUrl = file ? URL.createObjectURL(file) : undefined;
    scene = new Scene();
    const selectedProfile = resolveWebCookRuntimeProfile(
      profile.value as "portable-single" | "portable-pool" | "isolated-pthreads"
    );
    if (selected === "web") {
      const worker = createDefaultWebCookWorker({
        maxCanonicalInputBytes: 64 * 1024 * 1024,
        maxSourceWindowBytes: 64 * 1024 * 1024,
        maxDecodedProductBytes: 256 * 1024 * 1024,
        runtimeProfile: selectedProfile.selected
      });
      let framing: ReturnType<typeof webCookCatalogSceneFraming> | undefined;
      model = await openModel(file ?? sourceUrl.value.trim(), {
        cook: {
          worker,
          runtimeProfile: selectedProfile.selected,
          sessionId: `observer-${crypto.randomUUID()}`,
          sessionGeneration: ticket,
          budgets: {
            maxConcurrentWorkers: 1,
            maxSourceBytes: 512 * 1024 * 1024,
            maxWasmBytes: 64 * 1024 * 1024,
            maxOutputBytes: 128 * 1024 * 1024,
            maxQueuedEvents: 512
          },
          initialOutputPageCredits: 32,
          maxBufferedPages: 32,
          maxBufferedBytes: 32 * 262144,
          ledger: cookBudget,
          priority: 100
        },
        onCatalogReady: (value) => {
          catalog = value;
          framing = webCookCatalogSceneFraming(value, { fitHeight: 5.4, fitBase: [0, -1, 0] });
        }
      });
      if (!framing || framing.unknownBoundPrimitives)
        throw new Error("Complete model framing is unavailable");
      instance = model.instantiate();
      instance.scale.set(framing.scale, framing.scale, framing.scale);
      instance.position.set(...framing.offset);
      fit = { center: [...framing.center], radius: framing.radius };
      controller?.addEvidence("runtimeProfile", selectedProfile);
    } else {
      asset = await loadAssetRelease(sourceUrl.value.trim() || DEFAULT_OFFLINE, abortController.signal);
      for await (const cell of asset.cells(abortController.signal)) {
        await asset.activateCell(cell, scene, abortController.signal);
        activeCells.push(cell.key);
      }
      const box = asset.product.bounds;
      fit = {
        center: [0, 1, 2].map((axis) => (box[axis]! + box[axis + 3]!) / 2) as [number, number, number],
        radius: Math.max(0.01, Math.hypot(...[0, 1, 2].map((axis) => (box[axis + 3]! - box[axis]!) / 2)))
      };
    }
    if (ticket !== operation || abortController.signal.aborted) {
      await releaseScene();
      return;
    }
    if (instance) scene.add(instance);
    await renderer!.prepare(scene);
    camera = new PerspectiveCamera();
    camera.near = 0.01;
    camera.far = Math.max(100, fit.radius * 24);
    controls = new OrbitControls(camera, canvas);
    controls.minDistance = 0.01;
    controls.maxDistance = 100000;
    controls.target.set(...fit.center);
    camera.position.set(fit.center[0], fit.center[1], fit.center[2] + fit.radius * 2.5);
    camera.lookAt({ x: fit.center[0], y: fit.center[1], z: fit.center[2] });
    camera.update();
    const light = new DirectionalLight();
    light.intensity = 3;
    scene.add(light);
    resize();
    setStatus("ready: orbit / zoom / pan; Product is active");
    updateView();
  } catch (error) {
    if (ticket === operation) setStatus(`error: ${error instanceof Error ? error.message : String(error)}`);
    await releaseScene();
    if (runnerMode) throw error;
  }
}
function moveCamera(close: boolean): void {
  if (!camera || !scene) return;
  camera.position.set(fit.center[0], fit.center[1], fit.center[2] + fit.radius * (close ? 0.6 : 2.5));
  camera.lookAt({ x: fit.center[0], y: fit.center[1], z: fit.center[2] });
  camera.update();
  controls?.update();
  renderer?.invalidateTemporalHistory();
}
async function captureReadback(): Promise<ReadbackEvidence> {
  if (!renderer || !scene || !camera) throw new Error("No prepared scene");
  const owner = renderer;
  const context = canvas.getContext("webgpu")!;
  let capture: GPUBuffer | undefined;
  let width = 0,
    height = 0,
    stride = 0;
  const captureFrame = () => {
    const texture = context.getCurrentTexture();
    width = Math.min(128, texture.width);
    height = Math.min(128, texture.height);
    stride = Math.ceil((width * 4) / 256) * 256;
    capture = owner.device.createBuffer({
      size: stride * height,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    const encoder = owner.device.createCommandEncoder({ label: "Validation/present readback" });
    encoder.copyTextureToBuffer(
      {
        texture,
        origin: [Math.floor((texture.width - width) / 2), Math.floor((texture.height - height) / 2)]
      },
      { buffer: capture, bytesPerRow: stride },
      [width, height]
    );
    owner.device.queue.submit([encoder.finish()]);
  };
  owner.onFrameFinished.addOne(captureFrame);
  try {
    for (let i = 0; i < 240 && !capture; i++) {
      owner.render(scene, camera);
      await nextFrame();
    }
    if (!capture) throw new Error("No submitted production frame");
    await capture.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(capture.getMappedRange());
    let litPixels = 0;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const offset = y * stride + x * 4;
        if (bytes[offset]! + bytes[offset + 1]! + bytes[offset + 2]! > 15) litPixels++;
      }
    const sample = Array.from(bytes.slice(0, 16));
    capture.unmap();
    return { width, height, litPixels, sample };
  } finally {
    owner.onFrameFinished.remove(captureFrame);
    capture?.destroy();
  }
}
async function recoverDevice(): Promise<void> {
  if (!renderer) return;
  intentionallyLost = true;
  setStatus("destroying GPU device for explicit recovery...");
  const old = renderer;
  old.device.destroy();
  await old.device.lost;
  renderer = await old.recoverAfterDeviceLoss();
  if (renderer !== old) throw new Error("Recovery replaced the Renderer facade");
  intentionallyLost = false;
  gpuCollector?.remove();
  gpuCollector = controller
    ? attachGpuErrorCollection(renderer.device, controller, () => intentionallyLost || disposed)
    : undefined;
  renderer.devtools.selectProfile(
    prepareRendererProfile(renderer.devtools, { mode: "live", timestampEveryAttempts: 1, vsmHeaders: true })
  );
  renderer.devtools.setMode("live");
  resize();
  setStatus("device recovered; retained Product was rebuilt");
  updateView();
}
async function disposeCase(): Promise<Record<string, unknown>> {
  if (disposed) return { rendererDestroyed: true };
  disposed = true;
  abortController?.abort();
  await releaseScene();
  gpuCollector?.remove();
  renderer?.destroy();
  return { rendererDestroyed: true, sourceReleased: asset === undefined };
}
async function runValidation(): Promise<void> {
  if (!controller) return;
  try {
    controller.transition("negotiating");
    await ensureRenderer();
    controller.transition("ready");
    controller.transition("warming");
    sourceKind.value = "web";
    sourceUrl.value = DEFAULT_WEB;
    await loadModel();
    if (!renderer || !scene || !camera || !model) throw new Error("observer Product did not load");
    let rendered = false;
    for (let i = 0; i < 240 && !rendered; i++) {
      rendered = renderer.render(scene, camera, 1 / 60);
      if (!rendered) await nextFrame();
    }
    if (!rendered) throw new Error("observer did not produce a renderable bootstrap");
    const bootstrap = await captureReadback();
    controller.addEvidence("catalog", catalog ?? null);
    controller.addEvidence("bootstrap", {
      publication: renderer.sourcePublicationEvidence(),
      evidence: sourceEvidence(),
      readback: bootstrap
    });
    controller.transition("sampling");
    moveCamera(true);
    for (let i = 0; i < 90; i++) {
      renderer.render(scene, camera, 1 / 60);
      await nextFrame();
    }
    moveCamera(false);
    const frame = await captureReadback();
    controller.addEvidence("cameraCut", { evidence: sourceEvidence(), readback: frame });
    controller.addEvidence("readback", { bootstrap, cameraCut: frame });
    if (bootstrap.litPixels < 1 || frame.litPixels < 1)
      throw new Error("observer readback did not contain a meaningful frame");
    controller.addEvidence("firstMeaningfulFrame", {
      at: new Date().toISOString(),
      bootstrapLitPixels: bootstrap.litPixels,
      cameraCutLitPixels: frame.litPixels
    });
    controller.transition("draining");
    await renderer.device.queue.onSubmittedWorkDone();
    controller.pass();
  } catch (error) {
    controller.addEvidence("failureDiagnostics", sourceEvidence());
    controller.fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
}

sourceKind.addEventListener("change", () => {
  sourceUrl.value = sourceKind.value === "offline" ? DEFAULT_OFFLINE : DEFAULT_WEB;
  sourceFile.value = "";
  updateView();
});
loadButton.addEventListener("click", () => void loadModel());
replaceButton.addEventListener("click", () => void loadModel());
cancelButton.addEventListener("click", () =>
  abortController?.abort(new DOMException("cancelled", "AbortError"))
);
sourceFile.addEventListener("change", () => {
  if (sourceKind.value === "web") void loadModel();
});
breakButton.addEventListener("click", () => {
  sourceUrl.value = `${sourceUrl.value}.missing`;
  setStatus("source broken: next Load must surface the provider failure");
});
closeButton.addEventListener("click", () => moveCamera(true));
cutButton.addEventListener("click", () => moveCamera(false));
lossButton.addEventListener("click", () => void recoverDevice());
recoverButton.addEventListener("click", () => void recoverDevice());
window.addEventListener("resize", resize);
if (runnerMode) void runValidation();
else void loadModel();

if (!runnerMode) {
  const animate = () => {
    if (disposed) return;
    try {
      if (renderer && scene && camera) {
        controls?.update();
        renderer.render(scene, camera);
      }
    } catch (error) {
      setStatus(String(error));
    }
    requestAnimationFrame(animate);
  };
  requestAnimationFrame(animate);
}
window.addEventListener(
  "pagehide",
  () => {
    void disposeCase();
  },
  { once: true }
);
