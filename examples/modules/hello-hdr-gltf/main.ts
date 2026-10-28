import { exampleImageKernels } from "../../shared/image-kernels";
import { createDevToolsHost, DEMO_CAPTURE_BUDGET } from "../../shared/devtools-host.ts";
import { geometryProductGpuBudgetEvidence } from "../../../OEngine/src/gpu/GeometryProductGpuBudget.ts";
import {
  buildVirtualGeometrySceneSourceV1,
  load_oegpack_product,
  load_environment_map,
  parseOegPackSceneManifestV4,
  OrbitControls,
  PerspectiveCamera,
  ProjectionMappingType,
  Renderer,
  Scene
} from "../../../OEngine/src/index.ts";
import type { PreparedSceneMaterials } from "../../../OEngine/src/index.ts";
import { ImageTextureSource } from "../../../OEngine/src/assets/ImageTextureSource.ts";
import { imageTextureHash } from "../../../OEngine/src/assets/ImageTextureProduct.ts";
import { MATERIAL_TEXTURE_PROPERTIES } from "../../../OEngine/src/assets/PcMaterialTextures.ts";
import { parseGltfMaterial } from "../../../OEngine/src/loaders/gltf/gltfMaterials.ts";
import { textureFromGltf } from "../../../OEngine/src/loaders/gltf/gltfTextures.ts";
import { ShadeImage } from "../../../OEngine/src/texture/ShadeImage.ts";
import { ShadeTexture } from "../../../OEngine/src/texture/ShadeTexture.ts";

const element = <T extends HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing hello-hdr-gltf element #${id}`);
  return value as T;
};

const canvas = element<HTMLCanvasElement>("viewport");
const phase = element("phase");
const sceneState = element("scene-state");
const fpsOutput = element("quick-fps");
const errorOutput = element("error");
const panel = element("debug-panel");
const panelToggle = element<HTMLButtonElement>("panel-toggle");
const toneMapping = element<HTMLSelectElement>("tone-mapping");
const exposure = element<HTMLInputElement>("exposure");
const exposureValue = element("exposure-value");
const backgroundIntensity = element<HTMLInputElement>("background-intensity");
const backgroundIntensityValue = element("background-intensity-value");
const backgroundBlur = element<HTMLInputElement>("background-blur");
const backgroundBlurValue = element("background-blur-value");
const resetCamera = element<HTMLButtonElement>("reset-camera");

const scene = new Scene();
const camera = new PerspectiveCamera();
camera.fov_degrees = 45;
camera.near = 0.001;
camera.far = 10;
camera.transform.position.set(-0.045, 0.052, 0.058);
camera.transform.lookAt({ x: 0, y: 0.033, z: 0 });
const orbit = new OrbitControls(camera, canvas);
orbit.target.set(0, 0.033, 0);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.enablePan = false;
orbit.minDistance = 0.025;
orbit.maxDistance = 0.2;
orbit.reset();

let renderer: Renderer | undefined;
let running = false;
let disposed = false;
let lastTime = performance.now();
let lastFpsTime = lastTime;
let submittedFrameAtSample = 0;
let activeAsset: Awaited<ReturnType<typeof load_oegpack_product>> | undefined;
let pendingMaterials: PreparedSceneMaterials | undefined;
const imageSources = new Set<ImageTextureSource>();
const loadAbort = new AbortController();
const startupMarks: Record<string, number> = {};
const devtoolsEnabled = new URLSearchParams(location.search).get("devtools") !== "0";
const diagnosticHost = devtoolsEnabled;
let devtoolsHost: ReturnType<typeof createDevToolsHost> | undefined;
let sourceEvidence: unknown = null;
let failure: string | null = null;
let teardown: unknown = null;
let lastReport: ReturnType<typeof diagnosticReport> | undefined;
const gpuErrors: string[] = [];

function observeDevice(): void {
  renderer!.device.addEventListener("uncapturederror", (event) => {
    if (gpuErrors.length < 64) gpuErrors.push(event.error.message);
  });
}

function diagnosticReport() {
  return {
    source: sourceEvidence,
    failure,
    gpuErrors: [...gpuErrors],
    running,
    disposed,
    marks: { ...startupMarks },
    frame: renderer?.frame_count ?? 0,
    refinement: renderer?.sceneRefinementEvidence(scene) ?? null,
    memory: renderer?.graphics ? renderer.memoryEvidence() : null,
    accounting: renderer?.graphics?.resource_accounting.snapshot() ?? null,
    geometry: renderer?.device ? geometryProductGpuBudgetEvidence(renderer.device) : null,
    texture: renderer?.graphics?.texture_residency_if_created?.evidence() ?? null,
    products: [...imageSources].map((source) => ({
      identity: source.identity,
      width: source.directory.width,
      height: source.directory.height,
      mipCount: source.directory.mipCount,
      fullChain: source.directory.mipCount ===
        Math.floor(Math.log2(Math.max(source.directory.width, source.directory.height))) + 1,
      planes: source.directory.planes.map((plane) => ({ semantic: plane.semantic, target: plane.target }))
    })),
    camera: {
      position: [camera.transform.position.x, camera.transform.position.y, camera.transform.position.z],
      target: [orbit.target.x, orbit.target.y, orbit.target.z]
    },
    renderState: renderer
      ? {
          vsm: renderer.shadowVisibilityEnabled,
          ao: renderer.ambientOcclusionSettings,
          ssr: renderer.screenSpaceReflectionsSettings,
          temporal: renderer.fsr3_enabled,
          bloom: renderer.bloom_enabled,
          resolution: renderer.resolutionEvidence(),
          stages: renderer.mainFrameGraphEvidence()?.program.stages ?? []
        }
      : null,
    teardown
  };
}

async function releaseDiagnostic(): Promise<void> {
  if (disposed) return;
  devtoolsHost?.disposeUi();
  running = false;
  const owner = renderer;
  if (owner?.device && activeAsset) {
    await owner.releaseScene(scene);
    await owner.device.queue.onSubmittedWorkDone();
    await Promise.resolve();
    const texture = owner.graphics.texture_residency_if_created?.evidence();
    teardown = {
      texture,
      textureOwnerZero:
        !texture ||
        (texture.allocatedBytes === 0 &&
          texture.residentTextureCount === 0 &&
          texture.retiringTextureCount === 0 &&
          texture.pendingTextureCount === 0 &&
          texture.quarantinedTextureCount === 0 &&
          (!texture.virtual ||
            (texture.virtual.sources === 0 &&
              texture.virtual.resident === 0 &&
              texture.virtual.stagingBytes === 0))),
      geometry: geometryProductGpuBudgetEvidence(owner.device)
    };
  }
  lastReport = diagnosticReport();
  disposed = true;
  orbit.dispose();
  releaseScene();
}

/** Explicit diagnostic action using the real Renderer recovery, not a simulated device callback. */
async function recoverDiagnostic(): Promise<{ previousSession: string; session: string }> {
  if (!renderer || disposed) throw new Error("HDR Renderer is not active");
  running = false;
  devtoolsHost?.disposeUi();
  const previous = renderer;
  const session = previous.devtoolsPort.read.sessionId;
  previous.device.destroy();
  await previous.device.lost;
  renderer = await previous.recoverAfterDeviceLoss();
  observeDevice();
  // The example's authored profile is reapplied through the same public setters.
  renderer.packed_visibility_hzb_enabled = false;
  renderer.packed_visibility_current_hzb_late_recheck_enabled = false;
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.setToneMapping(toneMapping.value as "engine" | "neutral" | "aces" | "reinhard");
  updateExposure();
  updateBackground();
  resize();
  lastTime = performance.now();
  running = true;
  return { previousSession: session, session: renderer.devtoolsPort.read.sessionId };
}

function markStartup(name: string): void {
  startupMarks[name] = performance.now();
  performance.mark(`hello-hdr-gltf/${name}`);
}

function releaseScene(): void {
  loadAbort.abort();
  pendingMaterials?.cancel();
  pendingMaterials = undefined;
  activeAsset?.release();
  activeAsset = undefined;
  renderer?.destroy();
  for (const source of imageSources) source.close();
  imageSources.clear();
}

function setPhase(message: string): void {
  phase.textContent = message;
}

function resize(): void {
  if (!renderer) return;
  renderer.resize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.update();
  orbit.updateViewportSize();
}

function fail(reason: unknown): void {
  if (disposed) return;
  running = false;
  failure = reason instanceof Error ? reason.message : String(reason);
  releaseScene();
  setPhase("初始化失败");
  errorOutput.textContent = reason instanceof Error ? reason.message : String(reason);
  console.error(reason);
}

function updateBackground(): void {
  if (!renderer) return;
  const intensity = Number(backgroundIntensity.value);
  const blur = Number(backgroundBlur.value);
  backgroundIntensityValue.textContent = intensity.toFixed(2);
  backgroundBlurValue.textContent = blur.toFixed(2);
  renderer.setAuthoredBackgroundSettings({ exposure: intensity, blur });
}

function updateExposure(): void {
  if (!renderer) return;
  const value = Number(exposure.value);
  exposureValue.textContent = value.toFixed(2);
  renderer.setFixedExposure(value);
}

function resetView(): void {
  camera.transform.position.set(-0.045, 0.052, 0.058);
  camera.transform.lookAt({ x: 0, y: 0.033, z: 0 });
  camera.update();
  orbit.target.set(0, 0.033, 0);
  orbit.reset();
}

function frame(time: number): void {
  if (disposed) return;
  requestAnimationFrame(frame);
  if (!running || !renderer) return;
  const delta = Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
  lastTime = time;
  orbit.update(delta);
  renderer.render(camera, scene, delta);
  if (!canvas.dataset.refinement) {
    const refinement = renderer.sceneRefinementEvidence(scene);
    if (refinement?.phase === "view-settled") {
      markStartup("view-settled");
      setPhase("就绪 · 拖动旋转，滚轮缩放");
      canvas.dataset.refinement = JSON.stringify({
        marks: startupMarks,
        refinement,
        renderer: renderer.initializationEvidence(scene),
        geometry: activeAsset?.evidence(),
        memory: renderer.memoryEvidence()
      });
    }
  }
  if (time - lastFpsTime >= 500) {
    const elapsed = time - lastFpsTime;
    const submitted = renderer.frame_count - submittedFrameAtSample;
    fpsOutput.textContent = `${Math.round((submitted * 1000) / elapsed)} FPS`;
    submittedFrameAtSample = renderer.frame_count;
    lastFpsTime = time;
  }
}

async function start(): Promise<void> {
  markStartup("start");
  if (!navigator.gpu) throw new Error("当前浏览器没有 WebGPU，请使用支持 WebGPU 的浏览器。");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU canvas context。");

  // Dev-only comparison against a local cook without replacing the published
  // search-qualified closure: ?cooked=/@fs/<absolute-cook-directory>/
  const cookedOverride = new URLSearchParams(location.search).get("cooked");
  const base = cookedOverride
    ? cookedOverride.endsWith("/")
      ? cookedOverride
      : `${cookedOverride}/`
    : "/modules/hello-hdr-gltf/assets/cooked/";
  const environmentReady = load_environment_map(
    "/modules/hello-hdr-gltf/assets/venice_sunset_1k.hdr",
    ProjectionMappingType.Equirectangular,
    loadAbort.signal
  ).then((environment) => {
    markStartup("hdr-ready");
    return environment;
  });
  const catalogReady = (async () => {
    const response = await fetch(`${base}scene.materials.json`, { signal: loadAbort.signal });
    if (!response.ok) throw new Error(`无法读取预烘焙材质清单 (${response.status})`);
    const manifest = await response.json();
    if (manifest.schema !== "oengine-image-scene-materials-v2") {
      throw new Error("Expected schema4 image scene; recook required");
    }
    const sceneResponse = await fetch(`${base}${manifest.geometryManifest}`, { signal: loadAbort.signal });
    if (!sceneResponse.ok) throw new Error(`无法读取预烘焙场景清单 (${sceneResponse.status})`);
    const sceneBytes = await sceneResponse.arrayBuffer();
    if ((await imageTextureHash(new Uint8Array(sceneBytes))) !== manifest.geometryManifestHash) {
      throw new Error("Geometry manifest hash mismatch");
    }
    const sceneManifest = parseOegPackSceneManifestV4(sceneBytes);
    markStartup("scene-catalog-ready");
    return { manifest, sceneManifest, sceneBytes };
  })();
  const geometryReady = catalogReady.then(async ({ sceneManifest, sceneBytes }) => {
    const asset = await load_oegpack_product({
      kind: "http-range",
      url: `${base}${sceneManifest.packs[0]!.uri}`,
      init: { signal: loadAbort.signal }
    }, { manifest: sceneBytes, signal: loadAbort.signal, verifyPageSha256: false });
    if (loadAbort.signal.aborted) {
      asset.release();
      loadAbort.signal.throwIfAborted();
    }
    activeAsset = asset;
    markStartup("geometry-directory-ready");
    return asset;
  });
  // Observe concurrent failures immediately; the original promises retain their
  // rejection and publication still awaits every required input.
  void Promise.all([environmentReady, catalogReady, geometryReady]).catch(fail);
  setPhase("初始化原生 HDR 管线");
  const kernels = await exampleImageKernels();
  markStartup("kernels-ready");
  loadAbort.signal.throwIfAborted();
  renderer = new Renderer({
    imageTextureKernels: kernels,
    autoExposure: false,
    fixedExposure: Number(exposure.value),
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    renderScale: 1,
    ...(diagnosticHost ? { devtoolsBudget: DEMO_CAPTURE_BUDGET } : {})
  });
  renderer.packed_visibility_hzb_enabled = false;
  renderer.packed_visibility_current_hzb_late_recheck_enabled = false;
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  await renderer.initialize({ context });
  if (diagnosticHost) observeDevice();
  markStartup("renderer-ready");
  if (loadAbort.signal.aborted) {
    renderer.destroy();
    loadAbort.signal.throwIfAborted();
  }
  renderer.setToneMapping(toneMapping.value as "engine" | "neutral" | "aces" | "reinhard");

  resize();

  setPhase("打开离线 GeometryProduct / AVIF 纹理");
  const { manifest, sceneManifest } = await catalogReady;
  if (diagnosticHost) {
    sourceEvidence = {
      ...manifest.source,
      authoredHdr: "/modules/hello-hdr-gltf/assets/venice_sunset_1k.hdr",
      alphaModes: manifest.gltf.materials.map(
        (material: { alphaMode?: string }) => material.alphaMode ?? "OPAQUE"
      )
    };
  }
  const images = Array.from({ length: manifest.source.images }, () =>
    ShadeImage.fromEncodedImage(new ArrayBuffer(0), "image/png")
  );
  const textures = manifest.gltf.textures.map((texture: any) =>
    textureFromGltf(texture, images, manifest.gltf.samplers)
  );
  const materials = manifest.gltf.materials.map((material: any) => parseGltfMaterial(material, textures));
  const products = new Map<string, ImageTextureSource>();
  await Promise.all(
    manifest.products.map(async (product: { uri: string; identity: string; byteLength: number }) => {
      const source = await ImageTextureSource.open(
        new URL(base + product.uri, location.href).href, product.identity, product.byteLength, loadAbort.signal);
      if (disposed || loadAbort.signal.aborted) {
        source.close();
        loadAbort.signal.throwIfAborted();
        throw new Error("Scene was disposed");
      }
      imageSources.add(source);
      products.set(product.identity, source);
    })
  );
  markStartup("image-directories-ready");
  for (const [materialIndex, material] of materials.entries()) {
    const bindings = manifest.bindings[materialIndex];
    for (const property of MATERIAL_TEXTURE_PROPERTIES) {
      const binding = bindings[property];
      if (!binding) continue;
      const identity = manifest.products.find((candidate: { uri: string; identity: string }) => candidate.uri === binding.uri)?.identity;
      const product = identity ? products.get(identity) : undefined;
      const sampler = textures[binding.textureIndex];
      if (!product || !sampler) throw new Error(`预烘焙材质 ${materialIndex} 缺少 ${property} 纹理`);
      const texture = ShadeTexture.fromImageSource(product);
      for (const name of ["minFilter", "magFilter", "mipmapFilter", "wrapS", "wrapT", "wrapR", "dimensions"] as const)
        texture[name] = sampler[name];
      material[property] = texture;
    }
  }
  const prepared = await renderer.prepareVirtualGeometryMaterials(
    materials, manifest.instanceProfiles, loadAbort.signal
  );
  if (loadAbort.signal.aborted) {
    prepared.cancel();
    loadAbort.signal.throwIfAborted();
  }
  pendingMaterials = prepared;
  markStartup("materials-started");
  void prepared.texturesReady.then(() => markStartup("textures-ready"), fail);
  void prepared.programsReady.then(() => markStartup("material-pipelines-ready"), fail);
  const asset = await geometryReady;
  scene.lights.environment = await environmentReady;
  loadAbort.signal.throwIfAborted();
  setPhase("等待材质着色器 / GPU 纹理就绪");
  const mask = asset.pack.vertexFormats.reduce((value, format) => value | format.attributeMask, 0);
  const profile = {
    hasAuthoredVertexColor: (mask & (1 << 5)) !== 0,
    hasUv0: (mask & (1 << 3)) !== 0,
    hasUv1: (mask & (1 << 4)) !== 0,
    hasUv2: false,
    hasNormal: (mask & (1 << 1)) !== 0,
    hasTangent: (mask & (1 << 2)) !== 0
  };
  const residency = await renderer.uploadProductScene(scene, asset, ({ descriptor }) => {
    const profiles = Array.from({ length: descriptor.assetRecords.byteLength / 128 }, () => profile);
    const instances = sceneManifest.instances.map((instance, index) => ({
      assetIndex: sceneManifest.assets[instance.asset]!.assetRecordIndex,
      materialIndex: manifest.instanceMaterials[index] ?? 0,
      transform: instance.transform,
      flags: instance.flags
    }));
    return buildVirtualGeometrySceneSourceV1(descriptor, profiles, instances, materials, {
      fitHeight: 0.065,
      fitBase: [0, 0, 0]
    });
  }, {
    signal: loadAbort.signal,
    materials: pendingMaterials,
    residency: {
      requestedProfile: "HighEnd",
      configuredCapacityBytes: 128 * 1024 * 1024,
      configuredBankBytes: 32 * 1024 * 1024
    }
  });
  pendingMaterials = undefined;
  markStartup("scene-published");
  loadAbort.signal.throwIfAborted();
  void residency.settled().then(
    () => undefined,
    fail
  );
  running = true;
  lastTime = performance.now();
  lastFpsTime = lastTime;
  submittedFrameAtSample = renderer.frame_count;
  const owner = renderer;
  owner.onFrameFinished.addOne(() => {
    void owner.device.queue.onSubmittedWorkDone().then(() => {
      if (disposed || renderer !== owner) return;
      markStartup("first-completed-frame");
      canvas.dataset.initialization = JSON.stringify({
        marks: startupMarks,
        renderer: owner.initializationEvidence(scene),
        texture: owner.graphics.texture_residency.evidence(),
        preparation: owner.texturePreparationEvidence(),
        geometry: activeAsset?.evidence(),
        memory: owner.memoryEvidence()
      });
    }, fail);
  });
  requestAnimationFrame(frame);
  setPhase("基础层就绪 · 正在细化几何");
  sceneState.textContent = "Venice Mask · Venice Sunset HDR";
}

panelToggle.addEventListener("click", () => {
  const collapsed = panel.classList.toggle("collapsed");
  panelToggle.setAttribute("aria-expanded", String(!collapsed));
  panelToggle.textContent = collapsed ? "+" : "−";
});
toneMapping.addEventListener("change", () => renderer?.setToneMapping(toneMapping.value as "engine" | "neutral" | "aces" | "reinhard"));
exposure.addEventListener("input", updateExposure);
backgroundIntensity.addEventListener("input", updateBackground);
backgroundBlur.addEventListener("input", updateBackground);
resetCamera.addEventListener("click", resetView);
window.addEventListener("resize", resize);
window.addEventListener("pagehide", () => {
  devtoolsHost?.disposeUi();
  disposed = true;
  running = false;
  orbit.dispose();
  releaseScene();
}, { once: true });

if (diagnosticHost) {
  devtoolsHost = createDevToolsHost({
    renderer: () => renderer,
    report: () => lastReport ? { ...lastReport, disposed, teardown, failure } : diagnosticReport(),
    release: releaseDiagnostic,
    setCamera(position, target, cut) {
      camera.transform.position.set(...position);
      orbit.target.set(...target);
      orbit.reset();
      camera.update();
      if (cut) renderer?.invalidateTemporalHistory();
    },
    closeView() {
      camera.transform.position.set(-0.024, 0.043, 0.034);
      orbit.target.set(0, 0.033, 0);
      orbit.reset();
      camera.update();
      renderer?.invalidateTemporalHistory();
    }
  });
  Object.assign(window, { rendererDevTools: { ...devtoolsHost, recoverDevice: recoverDiagnostic } });
}

void start().catch(fail);
