import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { createVirtualTextureInspector } from "../../shared/virtual-texture-inspector.ts";
import "../../shared/virtual-texture-inspector.css";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { PANEL } from "./panel.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { exampleImageKernels } from "../../shared/image-kernels";
import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  VSM_DEFAULT_SETTINGS,
  type RenderDebugViewName,
  type VsmSettings
} from "../../../engine/src/index.ts";
import { createDevToolsHost } from "../../shared/devtools-host.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import {
  createSkyScene,
  GROUND_SCENE_DEFAULTS,
  SKY_SCENE_DEFAULTS,
  type GroundGridSpacingMeters,
  type GroundSceneSettings,
  type LightingDiagnostic,
  type SkySceneSettings
} from "./scene.ts";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "cooked",
  scene: () => skyScene?.scene
});
const ui = new ExampleControls(PANEL);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

declare global {
  interface Window {
    virtualTextureDemo: {
      report: () => Record<string, unknown>;
      setHashScale: (scale: number) => void;
    };
    rendererDevTools: ReturnType<typeof createDevToolsHost>;
  }
}

const element = <T extends HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing sky module element #${id}`);
  return value as T;
};

const canvas = element<HTMLCanvasElement>("viewport");
const phase = element("phase");
const elapsed = element("elapsed");

ui.output("diagnostics");
ui.output("dirty");

const sceneState: Mutable<SkySceneSettings> = { ...SKY_SCENE_DEFAULTS };
const groundState: Mutable<GroundSceneSettings> = { ...GROUND_SCENE_DEFAULTS };
const vsmState: Mutable<VsmSettings> = { ...VSM_DEFAULT_SETTINGS };
const quality = {
  antiAliasing: true,
  cameraJitter: true
};
const geometry = {
  hzb: true,
  sse: 0.5
};
const environment = {
  dynamicClearSkyIblUpdates: false,
  clearSkyProbeHorizontalStepMeters: 400,
  clearSkyProbeVerticalStepMeters: 20
};
let renderScale = 0.7;
const query = new URLSearchParams(location.search);
const foliageSampling = (query.get("foliageSampling") ?? "stratified") as "stable" | "stratified" | "fast";
const foliageHistory = query.get("foliageHistory") !== "off";
const autoExposure = query.get("exposure") === "auto";
const fixedExposure = Number(query.get("fixedExposure") ?? 3.2);
const DEFAULT_CAMERA_POSITION = Object.freeze({ x: 7, y: 4.5, z: 8 });
const DEFAULT_CAMERA_TARGET = Object.freeze({ x: 0, y: 2.45, z: 0 });
const camera = new PerspectiveCamera();
camera.fovDegrees = 45;
camera.near = 0.1;
camera.far = 500;
camera.position.set(DEFAULT_CAMERA_POSITION.x, DEFAULT_CAMERA_POSITION.y, DEFAULT_CAMERA_POSITION.z);
camera.lookAt(DEFAULT_CAMERA_TARGET);
const orbit = new OrbitControls(camera, canvas);
orbit.target.copy(DEFAULT_CAMERA_TARGET);
orbit.minDistance = 1.5;
orbit.maxDistance = 80;
orbit.maxPolarAngle = Math.PI * 0.49;
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.reset();
orbit.stopListenToKeyEvents();

let renderer: Renderer | undefined;
let skyScene: ReturnType<typeof createSkyScene> | undefined;
let cookedScene: Awaited<ReturnType<typeof loadCookedScene>> | undefined;
const abort = new AbortController();
let closing: Promise<void> | undefined;
let groundGridSpacingMeters: GroundGridSpacingMeters = 1;
let disposed = false;
let running = false;
let devtoolsHost: ReturnType<typeof createDevToolsHost> | undefined;
let lastTime = performance.now();
let frameCount = 0;
let cpuMs = 0;
const startTime = performance.now();

function setPhase(text: string): void {
  phase.textContent = text;
  elapsed.textContent = `${((performance.now() - startTime) / 1000).toFixed(1)} s`;
}

function fail(reason: unknown): void {
  loader.fail(reason);
  if (disposed) return;
  const message = reason instanceof Error ? reason.message : String(reason);
  running = false;
  ui.text("error", message);
  setPhase(message);
  console.error(reason);
}

function updateRange(id: string, value: number, digits = 2): void {
  ui.text(`${id}-value`, value.toFixed(digits));
}

function bindRange(
  id: string,
  target: Mutable<SkySceneSettings>,
  key: keyof SkySceneSettings,
  digits = 2
): void {
  ui.onChange(id, () => {
    target[key] = ui.number(id) as never;
    updateRange(id, ui.number(id), digits);
    applySettings();
  });
  updateRange(id, ui.number(id), digits);
}

function bindVsmRange(id: string, key: keyof VsmSettings, digits = 2): void {
  ui.onChange(id, () => {
    vsmState[key] = ui.number(id) as never;
    updateRange(id, ui.number(id), digits);
    if (renderer) {
      renderer.setVsmSettings({ [key]: ui.number(id) });
    }
    ui.text("dirty", "已应用");
  });
  updateRange(id, ui.number(id), digits);
}

function syncRendererSettings(): void {
  if (!renderer) return;
  renderer.shadowVisibilityEnabled = ui.flag("vsm");
  // VSM settings are edited through the shared module owner, not a copied snapshot.
  renderer.setResolutionScale(renderScale);
  renderer.fsr3_enabled = quality.antiAliasing;
  renderer.temporal_jitter_enabled = quality.cameraJitter;
  renderer.render_debug_view = ui.value("debug-view") as RenderDebugViewName;
  renderer.packed_visibility_hzb_enabled = geometry.hzb;
  renderer.packed_visibility_sse_threshold = geometry.sse;
  renderer.physical_clear_sky_ibl_updates_enabled = environment.dynamicClearSkyIblUpdates;
  renderer.setPhysicalClearSkyProbeSpacingMeters(
    environment.clearSkyProbeHorizontalStepMeters,
    environment.clearSkyProbeVerticalStepMeters
  );
}

function applySettings(): void {
  skyScene?.apply(sceneState);
  syncRendererSettings();
  ui.text("dirty", "已应用");
}

function applyGroundMaterial(): void {
  skyScene?.setGroundMaterial(groundState);
  renderer?.invalidateTemporalHistory();
  ui.text("dirty", "已应用");
}

function resize(): void {
  if (!renderer) return;
  const width = Math.max(320, window.innerWidth);
  const height = Math.max(240, window.innerHeight);
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function setQuality(key: keyof typeof quality, checked: boolean): void {
  quality[key] = checked;
  if (key === "antiAliasing" && !checked) {
    // Renderer temporal bypass requires native output resolution.
    renderScale = 1;
    ui.set("render-scale", "1");
    ui.text("render-scale-value", "100%");
  }
  renderer?.invalidateTemporalHistory();
  syncRendererSettings();
  ui.text("dirty", "已应用");
}

function report(): Record<string, unknown> {
  return {
    example: "virtual-texture",
    design: "Island Tree / virtual textures",
    source: import.meta.url,
    scene: {
      ...sceneState,
      groundGridSpacingMeters,
      ground: { ...groundState }
    },
    metadata: skyScene?.metadata ?? null,
    assetRelease: cookedScene
      ? {
          releaseId: cookedScene.releaseId,
          framing: cookedScene.framing,
          initialization: cookedScene.initialization
        }
      : null,
    camera: {
      position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
      target: { x: orbit.target.x, y: orbit.target.y, z: orbit.target.z }
    },
    vsm: {
      enabled: ui.flag("vsm"),
      settings: renderer?.vsmSettings ?? vsmState,
      diagnostics: renderer?.vsmDiagnostics?.() ?? null
    },
    quality: {
      ...quality,
      renderScale,
      jitterActive: renderer?.temporalJitterActive ?? false
    },
    geometry: {
      hzb: renderer?.packed_visibility_hzb_enabled ?? geometry.hzb,
      sse: renderer?.packed_visibility_sse_threshold ?? geometry.sse,
      debugView: renderer?.render_debug_view ?? "none",
      instances: skyScene?.metadata.instances ?? null,
      triangles: skyScene?.metadata.triangles ?? null
    },
    environment: {
      dynamicClearSkyIblUpdates:
        renderer?.physical_clear_sky_ibl_updates_enabled ?? environment.dynamicClearSkyIblUpdates,
      clearSkyProbeSpacingMeters: renderer?.physical_clear_sky_probe_spacing_meters ?? [
        environment.clearSkyProbeHorizontalStepMeters,
        environment.clearSkyProbeVerticalStepMeters
      ]
    },
    textures: renderer?.graphics.texture_residency_if_created?.evidence() ?? null,
    refinement: skyScene ? (renderer?.sceneRefinementEvidence(skyScene.scene) ?? null) : null,
    materials:
      cookedScene?.materials.map((material) => ({
        transparencyMode: material.transparency_mode,
        coverageMethod: material.alpha_method,
        alphaCutoff: material.alpha_method === "threshold" ? material.alpha_cutoff : null,
        hashScale: material.alpha_method === "hashed" ? material.alpha_hash_scale : null,
        alphaMaxLod: material.alpha_method === "hashed" ? material.alpha_hash_max_lod : null,
        hashDomain: material.alpha_method === "hashed" ? [...material.alpha_hash_domain] : null,
        thinTransmissionWeight: material.translucency_weight,
        image: material.texture_albedo?.image_source
          ? {
              width: material.texture_albedo.image_source.directory.width,
              height: material.texture_albedo.image_source.directory.height,
              coverageProfile: material.texture_albedo.image_source.directory.coverageProfile ?? null,
              planes: material.texture_albedo.image_source.directory.planes.map((plane) => ({
                mode: plane.mode,
                target: plane.target,
                alphaConstant: plane.constants[3]
              }))
            }
          : null
      })) ?? [],
    resolution: renderer?.resolutionEvidence() ?? null,
    submission: renderer?.frameSubmissionEvidence() ?? null,
    frame: renderer?.frame_count ?? frameCount,
    devtools: renderer
      ? { deviceLost: renderer.deviceLost, rejectedCallbacks: renderer.devtools.rejectedCallbacks }
      : null
  };
}

function refreshDiagnostics(): void {
  ui.text("diagnostics", JSON.stringify(report(), null, 2));
}

function frame(time: number): void {
  if (disposed) return;
  requestAnimationFrame(frame);
  if (!running || !renderer || !skyScene) return;
  const delta = Math.min((time - lastTime) / 1000, 0.1);
  lastTime = time;
  orbit.update(delta);
  const started = performance.now();
  if (allowPanelFrame(renderer)) renderer.render(skyScene.scene, camera, delta);
  cpuMs = performance.now() - started;
  frameCount += 1;
}

function wireControls(): void {
  ui.set("foliage-sampling", foliageSampling);
  ui.set("foliage-history", foliageHistory);
  for (const id of ["foliage-sampling", "foliage-history"]) {
    ui.onChange(id, () => {
      const next = new URL(location.href);
      next.searchParams.set("foliageSampling", ui.value("foliage-sampling"));
      next.searchParams.set("foliageHistory", ui.flag("foliage-history") ? "on" : "off");
      location.assign(next.href);
    });
  }
  ui.onChange("ground-grid-spacing", () => {
    groundGridSpacingMeters = Number(ui.value("ground-grid-spacing")) as GroundGridSpacingMeters;
    skyScene?.setGroundGridSpacing(groundGridSpacingMeters);
    renderer?.invalidateTemporalHistory();
    ui.text("dirty", "已应用");
  });
  ui.onChange("ground-base-color", () => {
    groundState.baseColor = ui.value("ground-base-color");
    applyGroundMaterial();
  });
  ui.onChange("ground-roughness", () => {
    if (!ui.validate("ground-roughness")) return;
    groundState.roughness = ui.number("ground-roughness");
    applyGroundMaterial();
  });
  ui.onChange("ground-metallic", () => {
    if (!ui.validate("ground-metallic")) return;
    groundState.metallic = ui.number("ground-metallic");
    applyGroundMaterial();
  });
  for (const [controlId, property] of [
    ["grid-background-color", "gridBackgroundColor"],
    ["grid-minor-color", "gridMinorColor"],
    ["grid-major-color", "gridMajorColor"]
  ] as const) {
    ui.onChange(controlId, () => {
      groundState[property] = ui.value(controlId);
      ui.text("dirty", "网格颜色待应用");
    });
  }
  ui.onAction("apply-grid-colors", () => {
    skyScene?.setGroundGridColors(groundState);
    renderer?.invalidateTemporalHistory();
    ui.text("dirty", "已应用");
  });
  bindRange("sun-azimuth", sceneState, "sunAzimuth", 1);
  bindRange("sun-elevation", sceneState, "sunElevation", 1);
  bindRange("sun", sceneState, "sunScale");
  bindRange("sky", sceneState, "skyScale");
  bindVsmRange("vsm-radius", "filterRadiusTexels");
  bindVsmRange("vsm-depth-bias", "depthBiasTexels");
  bindVsmRange("vsm-angular-bias", "angularBiasTexels");
  bindVsmRange("vsm-coverage", "clipExtentScale");
  ui.onChange("aerial-perspective", () => {
    sceneState.aerial = ui.flag("aerial-perspective");
    applySettings();
  });
  ui.onChange("lighting-contribution", () => {
    sceneState.lightingView = ui.value("lighting-contribution") as LightingDiagnostic;
    applySettings();
  });
  ui.onChange("debug-view", syncRendererSettings);
  ui.onChange("hzb", () => {
    geometry.hzb = ui.flag("hzb");
    syncRendererSettings();
    renderer?.invalidateTemporalHistory();
    ui.text("dirty", "已应用");
  });
  ui.onChange("sse", () => {
    if (!ui.validate("sse")) return;
    geometry.sse = ui.number("sse");
    syncRendererSettings();
    renderer?.invalidateTemporalHistory();
    ui.text("dirty", "已应用");
  });
  ui.onChange("ibl-updates", () => {
    environment.dynamicClearSkyIblUpdates = ui.flag("ibl-updates");
    syncRendererSettings();
    ui.text("dirty", "已应用");
  });
  ui.onChange("ibl-horizontal-step", () => {
    if (!ui.validate("ibl-horizontal-step")) return;
    environment.clearSkyProbeHorizontalStepMeters = ui.number("ibl-horizontal-step");
    syncRendererSettings();
    ui.text("dirty", "已应用");
  });
  ui.onChange("ibl-vertical-step", () => {
    if (!ui.validate("ibl-vertical-step")) return;
    environment.clearSkyProbeVerticalStepMeters = ui.number("ibl-vertical-step");
    syncRendererSettings();
    ui.text("dirty", "已应用");
  });
  ui.onChange("vsm", () => {
    syncRendererSettings();
  });
  ui.onChange("foliage-hash-scale", () => setHashScale(ui.number("foliage-hash-scale")));
  ui.onChange("fsr3", () => setQuality("antiAliasing", ui.flag("fsr3")));
  ui.onChange("jitter", () => setQuality("cameraJitter", ui.flag("jitter")));
  ui.watch("vsm-radius", () => ui.disable("vsm-radius", renderer?.vsmSettings.filterMode !== "soft-pcss"));
  ui.onChange("vsm-filter", () => {
    renderer?.setVsmSettings({ filterMode: ui.value("vsm-filter") as VsmSettings["filterMode"] });
    syncRendererSettings();
  });
  ui.onChange("vsm-debug-view", () => {
    renderer?.setVsmSettings({ debugView: ui.value("vsm-debug-view") as VsmSettings["debugView"] });
    syncRendererSettings();
  });
  ui.onAction("vsm-rebuild", () => {
    renderer?.invalidateVsmPages();
    ui.text("dirty", "已应用");
  });
  ui.onAction("vsm-reset", () => {
    Object.assign(vsmState, VSM_DEFAULT_SETTINGS);
    renderer?.setVsmSettings(VSM_DEFAULT_SETTINGS);
    syncVsmInputs();
    syncRendererSettings();
  });
  ui.onChange("render-scale", () => {
    renderScale = ui.number("render-scale");
    ui.text("render-scale-value", `${Math.round(renderScale * 100)}%`);
    syncRendererSettings();
  });
  ui.onAction("frame-scene", () => {
    camera.position.set(DEFAULT_CAMERA_POSITION.x, DEFAULT_CAMERA_POSITION.y, DEFAULT_CAMERA_POSITION.z);
    camera.lookAt(DEFAULT_CAMERA_TARGET);
    orbit.target.copy(DEFAULT_CAMERA_TARGET);
    orbit.reset();
    renderer?.invalidateTemporalHistory();
  });
  ui.onAction("fullscreen", () => {
    void document.documentElement.requestFullscreen?.();
  });
  ui.onAction("export", () => {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `virtual-texture-${renderer?.frame_count ?? 0}.png`;
      link.click();
      URL.revokeObjectURL(url);
    }, "image/png");
  });
  ui.set("exposure-mode", autoExposure ? "auto" : "fixed");
  ui.set("fixed-exposure", String(fixedExposure));
  ui.onChange("exposure-mode", () => {
    const next = new URL(location.href);
    next.searchParams.set("exposure", ui.value("exposure-mode"));
    next.searchParams.set("fixedExposure", ui.value("fixed-exposure"));
    location.assign(next.href);
  });
  ui.onChange("fixed-exposure", () => {
    if (autoExposure) return;
    const next = new URL(location.href);
    next.searchParams.set("fixedExposure", ui.value("fixed-exposure"));
    location.assign(next.href);
  });
  window.addEventListener("resize", resize);
  ui.status(
    "geometry-summary",
    "sse",
    () =>
      `${skyScene?.metadata.instances ?? "--"} instances · ${skyScene?.metadata.triangles ?? "--"} triangles · HZB ${
        (renderer?.packed_visibility_hzb_enabled ?? geometry.hzb) ? "on" : "off"
      } · LOD SSE ${(renderer?.packed_visibility_sse_threshold ?? geometry.sse).toFixed(1)} px`
  );
  ui.status(
    "material-summary",
    "hzb",
    () => "Island Tree · 8K virtual textures · hashed alpha leaves · original grid ground"
  );
  ui.status("ibl-summary", "ibl-updates", () => {
    const [horizontalStepMeters, verticalStepMeters] = renderer?.physical_clear_sky_probe_spacing_meters ?? [
      environment.clearSkyProbeHorizontalStepMeters,
      environment.clearSkyProbeVerticalStepMeters
    ];
    return (renderer?.physical_clear_sky_ibl_updates_enabled ?? environment.dynamicClearSkyIblUpdates)
      ? `Dynamic clear-sky IBL: on · ${horizontalStepMeters}m × ${verticalStepMeters}m probe grid`
      : "Dynamic clear-sky IBL: frozen · reuses the last committed probe";
  });
}

function syncVsmInputs(): void {
  for (const [id, value, digits] of [
    ["vsm-radius", vsmState.filterRadiusTexels, 2],
    ["vsm-depth-bias", vsmState.depthBiasTexels, 2],
    ["vsm-angular-bias", vsmState.angularBiasTexels, 2],
    ["vsm-coverage", vsmState.clipExtentScale, 2]
  ] as const) {
    ui.set(id, String(value));
    updateRange(id, value, digits);
  }
  ui.set("vsm-filter", vsmState.filterMode);
  ui.set("vsm-debug-view", vsmState.debugView);
}

async function start(): Promise<void> {
  if (!navigator.gpu) throw new Error("当前浏览器没有 WebGPU，请使用支持 WebGPU 的浏览器。");
  const context = canvas.getContext("webgpu");
  if (!context) throw new Error("无法创建 WebGPU canvas context");
  skyScene = createSkyScene();
  wireControls();
  setPhase("准备图像编码内核…");
  const imageTextureKernels = await loader.task("environment", "读取并校验本地图像处理内核", () =>
    exampleImageKernels()
  );
  if (disposed) return;
  setPhase("初始化 WebGPU…");
  renderer = new Renderer({
    autoExposure,
    fixedExposure,
    imageTextureKernels,
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: {
      enabled: false
    },
    renderScale,
    foliage: {
      sampling: foliageSampling,
      historyProtection: foliageHistory
    },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  renderer.packed_visibility_hzb_enabled = geometry.hzb;
  renderer.packed_visibility_sse_threshold = geometry.sse;
  renderer.bloom_enabled = false;
  await loader.initialize(renderer, { context });
  const setCamera = (
    position: readonly [number, number, number],
    target: readonly [number, number, number],
    cut = true
  ): void => {
    orbit.reset();
    camera.position.set(...position);
    orbit.target.set(...target);
    camera.lookAt(orbit.target);
    camera.update();
    orbit.update(0);
    camera.update();
    if (cut) renderer?.invalidateTemporalHistory();
  };
  devtoolsHost = createDevToolsHost({
    renderer: () => renderer,
    report,
    release: dispose,
    setCamera,
    closeView: () => setCamera([2, 3, 2], [0, 2.45, 0])
  });
  window.rendererDevTools = devtoolsHost;
  ui.panel.onDispose(() => devtoolsHost?.disposeUi());
  resize();
  renderer.setVsmSettings(vsmState);
  applySettings();
  setPhase("加载离线 Cook 资产…");
  cookedScene = await loadCookedScene(
    renderer,
    skyScene.scene,
    new URL("./assets/cooked/", location.href).href,
    abort.signal,
    setPhase,
    1024 ** 3
  );
  if (disposed) {
    await cookedScene.dispose();
    return;
  }
  await loader.prepare(renderer, skyScene.scene);
  skyScene.attachMaterials(cookedScene.materials);
  renderer.invalidateTemporalHistory();
  skyScene.setOfflineMetadata({
    instances: cookedScene.manifest.placements,
    triangles: cookedScene.manifest.sourceTriangles
  });
  const inspector = createVirtualTextureInspector(renderer, ui);
  ui.panel.onDispose(() => inspector.dispose());
  running = true;
  setPhase(`就绪 · ${skyScene.metadata.instances} 个实例 / ${skyScene.metadata.triangles} 三角形`);
  refreshDiagnostics();
  const leaf = cookedScene.materials.find((material) => material.alpha_method === "hashed");
  if (leaf) ui.set("foliage-hash-scale", String(leaf.alpha_hash_scale));
  window.virtualTextureDemo = { report, setHashScale };
  requestAnimationFrame(frame);
}

function setHashScale(scale: number): void {
  if (![0.05, 0.3, 0.5].includes(scale)) throw new RangeError("Unsupported foliage hash scale");
  for (const material of cookedScene?.materials ?? []) {
    if (material.alpha_method === "hashed") material.alpha_hash_scale = scale;
  }
  ui.set("foliage-hash-scale", String(scale));
  renderer?.invalidateTemporalHistory();
}

function dispose(): Promise<void> {
  loader.cancel();
  if (closing) return closing;
  disposed = true;
  running = false;
  abort.abort();
  orbit.dispose();
  closing = (async () => {
    await cookedScene?.dispose();
    renderer?.destroy();
  })();
  return closing;
}

window.addEventListener("pagehide", () => void dispose(), { once: true });

void start()
  .then(() => {
    observeRendererControls(ui, () => renderer);
    mountLibraryPanel({
      id: "virtual-texture",
      panel: ui.panel,
      ui,
      renderer: () => renderer,
      scene: () => skyScene?.scene,
      camera,
      controls: () => orbit,
      canvas,
      modules: ["vsm"],
      physicalSky: true,
      nativeBaseline: false,
      resetCamera: () => {
        void ui.run("frame-scene");
      },
      release: dispose,
      report: report,
      framing: () => cookedScene?.framing
    });
  })
  .catch(fail);

window.addEventListener("pagehide", () => ui.dispose(), { once: true });

ui.panel.onRefresh(refreshDiagnostics, { folder: ui.section("Diagnostics"), intervalMs: 1000 });

ui.panel.onRefresh(
  () => {
    elapsed.textContent = `${((performance.now() - startTime) / 1000).toFixed(1)} s`;
  },
  { intervalMs: 1000 }
);

ui.metric("quick-cpu", "Render call", () => `${cpuMs.toFixed(2)} ms`);
ui.metric("quick-gpu", "GPU command", () => "--");
