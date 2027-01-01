import { registerAuthoredSolarDisc } from "../../engine/src/render/environment/InternalAuthoredSolarDisc.ts";
import { registerAuthoredEmitterPlacements } from "../../engine/src/light/InternalAuthoredEmitterBinding.ts";
import {
  FirstPersonControls,
  PerspectiveCamera,
  PointLight,
  RectAreaLight,
  Renderer,
  Scene,
  SpotLight,
  type Node3D
} from "../../engine/src/index.ts";
import { geometryProductGpuBudgetEvidence } from "../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { readDevToolsFrames, nativeScopeSummary } from "../../engine/src/devtools/index.ts";
import { loadAssetRelease } from "../../engine/src/loaders/loadAssetRelease.ts";
import { loadCookedScene } from "../lib/cooked-scene.ts";
import { ExampleDebugPanel } from "../shared/debug-panel.ts";
import {
  DEMO_CAPTURE_BUDGET,
  createDevToolsHost,
  mountDemoDevTools
} from "../shared/devtools-host.ts";
import { createSceneHost } from "../shared/scene-host.ts";
import { ExampleFramePacing } from "../shared/frame-pacing.ts";
import { exampleImageKernels } from "../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../shared/loading-screen.ts";
import { allowPanelFrame } from "../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../shared/panel-runtime.ts";
import { BLENDER_SCENES, findBlenderScene } from "./registry.ts";

import { Texture, TextureImage } from "../../engine/src/index.ts";
import { Sampler2D } from "../../engine/src/texture/Sampler2D.ts";
import { encodeFloat16 } from "../../engine/src/core/Float16.ts";
import { decodeRgbe } from "../../engine/src/loaders/rgbe.ts";
import { sourceCamera, sourceLighting, sourceFrame, type BlenderSceneMeta, type Vec3 } from "./source-input.ts";
import { configureAuthoredPortalMaterial } from "../../engine/src/material/InternalAuthoredPortalMaterial.ts";
import { planAuthoredPortals,bindAuthoredPortalProduct } from "./authored-portal-plan.ts";
import { bindSourceMaterialProduct,applySourceMaterialProduct } from "./source-material-plan.ts";
import { setInternalAuthoredDirectionalEmitter, setInternalLightRadiometry } from "../../engine/src/light/InternalLightRadiometry.ts";

const RESOURCE_BUDGET = Object.freeze({
  // All three Blender scenes have <= 26 MiB cooked geometry; 128 MiB unified pool leaves >4x headroom
  // while keeping D3D12 heap / Windows commit pressure safe on 4 GB GPUs.
  geometryCapacityBytes: 128 * 1024 ** 2,
  metadataBytes: 16 * 1024 ** 2
});

const query = new URLSearchParams(location.search);
const sceneSpec = findBlenderScene(query.get("scene"));
document.title = `${sceneSpec.title} · EEngine`;

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;
const elapsedEl = document.getElementById("elapsed")!;

const scene = new Scene();
const camera = new PerspectiveCamera();
const abort = new AbortController();
const loader = new ExampleLoadingScreen({ name: sceneSpec.title, mode: "cooked", scene: () => scene });

const started = performance.now();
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
let meta: BlenderSceneMeta | null = null;
let releasePromise: Promise<void> | undefined;
let disposeDevTools: (() => void) | undefined;
let resizeObserver: ResizeObserver | undefined;
let ready = false;
let closing = false;
let closeSourceMaterials:(()=>void)|undefined;
let initialized = false;
let frameId = 0;
let previousSubmit: number | null = null;
let activeView = query.get("view") ?? "";

function setPhase(value: string): void {
  if (closing || phase === value) return;
  phase = value;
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

/** Orient a Node3D so local +Z points along `forward` and +X aligns with optional `rightHint`. */
function orientNodePlusZ(node: Node3D, forward: Vec3, rightHint?: Vec3): void {
  let fx = forward[0],
    fy = forward[1],
    fz = forward[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;

  let rx: number, ry: number, rz: number;
  if (rightHint) {
    // Orthogonalize rightHint against forward
    const d = rightHint[0] * fx + rightHint[1] * fy + rightHint[2] * fz;
    rx = rightHint[0] - d * fx;
    ry = rightHint[1] - d * fy;
    rz = rightHint[2] - d * fz;
  } else {
    rx = fz;
    ry = 0;
    rz = -fx;
  }
  let rl = Math.hypot(rx, ry, rz);
  if (rl < 1e-4) {
    rx = -fy;
    ry = fx;
    rz = 0;
    rl = Math.hypot(rx, ry, rz) || 1;
  }
  rx /= rl;
  ry /= rl;
  rz /= rl;

  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;

  const m00 = rx,
    m01 = ux,
    m02 = fx;
  const m10 = ry,
    m11 = uy,
    m12 = fy;
  const m20 = rz,
    m21 = uz,
    m22 = fz;
  const trace = m00 + m11 + m22;
  let qw: number, qx: number, qy: number, qz: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    qw = 0.25 * s;
    qx = (m21 - m12) / s;
    qy = (m02 - m20) / s;
    qz = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }
  node.quaternion.set(qx, qy, qz, qw);
}

/** Reproject a Blender equirectangular HDR (PANO +X forward, +Z up) into EEngine's
 * exact `environment_ibl.ts` octahedral mapping (`oct_decode` in Y-up world space). */
async function loadBlenderWorldHdr(url: URL, strength: number, signal: AbortSignal, sha256?: string): Promise<Texture> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`World HDR load failed: HTTP ${res.status} (${url.pathname})`);
  const bytes = await res.arrayBuffer();
  if (sha256) {
    const actual = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b=>b.toString(16).padStart(2,"0")).join("");
    if (actual!==sha256) throw new Error("Stale authored angular sky source");
  }
  const decoded = decodeRgbe(bytes);
  const sw = decoded.width;
  const sh = decoded.height;
  const src = decoded.data;
  const octRes = Math.min(512, Math.max(256, sh));
  const sampler = Sampler2D.uint16(4, octRes, octRes);
  const dst = sampler.data;
  const oneHalf = encodeFloat16(1);
  const sampleBilinear = (u: number, v: number): [number, number, number] => {
    const fu = (((u % 1) + 1) % 1) * sw - 0.5;
    const fv = Math.max(0, Math.min(1, v)) * sh - 0.5;
    const x0 = ((Math.floor(fu) % sw) + sw) % sw;
    const x1 = (x0 + 1) % sw;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(fv)));
    const y1 = Math.max(0, Math.min(sh - 1, y0 + 1));
    const tx = fu - Math.floor(fu);
    const ty = fv - Math.floor(fv);
    const w00 = (1 - tx) * (1 - ty);
    const w10 = tx * (1 - ty);
    const w01 = (1 - tx) * ty;
    const w11 = tx * ty;
    const i00 = (y0 * sw + x0) * 4;
    const i10 = (y0 * sw + x1) * 4;
    const i01 = (y1 * sw + x0) * 4;
    const i11 = (y1 * sw + x1) * 4;
    return [
      Math.max(0, (src[i00]! * w00 + src[i10]! * w10 + src[i01]! * w01 + src[i11]! * w11) * strength),
      Math.max(0, (src[i00 + 1]! * w00 + src[i10 + 1]! * w10 + src[i01 + 1]! * w01 + src[i11 + 1]! * w11) * strength),
      Math.max(0, (src[i00 + 2]! * w00 + src[i10 + 2]! * w10 + src[i01 + 2]! * w01 + src[i11 + 2]! * w11) * strength)
    ];
  };
  for (let ty = 0; ty < octRes; ty++) {
    const py = ((ty + 0.5) / octRes) * 2 - 1;
    for (let tx = 0; tx < octRes; tx++) {
      const px = ((tx + 0.5) / octRes) * 2 - 1;
      // Exact match to `environment_ibl.ts:oct_decode` (z-folded Y-up world direction)
      let dx = px;
      let dy = py;
      const dz = 1 - Math.abs(px) - Math.abs(py);
      if (dz < 0) {
        const corr = -dz;
        dx += dx > 0 ? -corr : corr;
        dy += dy > 0 ? -corr : corr;
      }
      const invLen = 1 / (Math.hypot(dx, dy, dz) || 1);
      const ex = dx * invLen;
      const ey = dy * invLen;
      const ez = dz * invLen;
      // EEngine Y-up (ex, ey, ez) -> Blender Z-up (bx=ex, by=-ez, bz=ey)
      const u = 0.5 - Math.atan2(-ez, ex) / (2 * Math.PI);
      const v = Math.acos(Math.max(-1, Math.min(1, ey))) / Math.PI;
      const [r, g, b] = sampleBilinear(u, v);
      const outOff = (ty * octRes + tx) * 4;
      dst[outOff] = encodeFloat16(Math.min(65504, r));
      dst[outOff + 1] = encodeFloat16(Math.min(65504, g));
      dst[outOff + 2] = encodeFloat16(Math.min(65504, b));
      dst[outOff + 3] = oneHalf;
    }
  }
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}

async function applyBlenderSceneLighting(info: BlenderSceneMeta, assetBase: URL): Promise<void> {
  const { background, envFile, envStrength, envSha256, disk, direction, direct, sunAngularDiameter } = sourceLighting(info);
  const environment = scene.physical_environment;
  if (envFile) {
    scene.lights.environment = await loadBlenderWorldHdr(new URL(`cooked/${envFile}`, assetBase), envStrength, abort.signal, envSha256);
    if (disk) registerAuthoredSolarDisc(scene.lights.environment, disk);
    environment.setSource("authored");
  } else if (background) {
    const sampler = Sampler2D.uint16(4, 16, 16);
    const pixel = [...background.map(encodeFloat16), encodeFloat16(1)];
    for (let offset = 0; offset < sampler.data.length; offset++) sampler.data[offset] = pixel[offset % 4]!;
    const image = TextureImage.fromSampler2D(sampler);
    image.color_space = 2;
    scene.lights.environment = Texture.from(image);
    environment.setSource("authored");
  }
  const irradiance: Vec3 = direct ?? [0, 0, 0];
  environment.setSun(direction ?? environment.sunDirectionWorld, irradiance);
  environment.setSolarEnabled(irradiance.some(channel => channel > 0));
  if (renderer && sunAngularDiameter !== undefined && sunAngularDiameter > 0) {
    const sunLightSize = Math.max(0.1, Math.min(16.0, Math.tan(sunAngularDiameter * 0.5) / 0.00465));
    renderer.setVsmSettings({ lightSize: sunLightSize });
  }
  for (const lightSpec of info.lights) {
    if (lightSpec.type === "point") {
      const p = new PointLight();
      p.name = lightSpec.name;
      p.color.set(lightSpec.color[0], lightSpec.color[1], lightSpec.color[2], 1);
      p.intensity = lightSpec.intensity;
      p.distance = 0;
      p.casts_shadow = lightSpec.castsShadow ?? true;
      p.radius = lightSpec.radius ?? 0;
      p.position.set(lightSpec.position[0], lightSpec.position[1], lightSpec.position[2]);
      setInternalLightRadiometry(p, lightSpec.radiometricFalloff);
      scene.add(p);
    } else if (lightSpec.type === "spot") {
      const s = new SpotLight();
      s.name = lightSpec.name;
      s.color.set(lightSpec.color[0], lightSpec.color[1], lightSpec.color[2], 1);
      s.intensity = lightSpec.intensity;
      s.angle = lightSpec.angle ?? 0.6;
      s.penumbra = lightSpec.penumbra ?? 0.3;
      s.distance = 0;
      s.casts_shadow = lightSpec.castsShadow ?? true;
      s.radius = lightSpec.radius ?? 0;
      s.position.set(lightSpec.position[0], lightSpec.position[1], lightSpec.position[2]);
      if (lightSpec.direction) orientNodePlusZ(s, lightSpec.direction);
      setInternalLightRadiometry(s, lightSpec.radiometricFalloff);
      scene.add(s);
    } else if (lightSpec.type === "rect") {
      const r = new RectAreaLight();
      r.name = lightSpec.name;
      r.width = lightSpec.width ?? 1;
      r.height = lightSpec.height ?? 1;
      r.color.set(lightSpec.color[0], lightSpec.color[1], lightSpec.color[2], 1);
      r.intensity = lightSpec.intensity;
      r.distance = 0;
      r.casts_shadow = lightSpec.castsShadow ?? true;
      r.position.set(lightSpec.position[0], lightSpec.position[1], lightSpec.position[2]);
      if (lightSpec.direction) orientNodePlusZ(r, lightSpec.direction, lightSpec.right);
      setInternalLightRadiometry(r, lightSpec.radiometricFalloff);
      scene.add(r);
    }
  }
}

const host = createSceneHost(sceneSpec.id, query, camera, () => scene, () => renderer, setCamera);
let detachHost: (() => void) | undefined;

function setCamera(position: readonly number[], target: readonly number[], cut = true): void {
  controls?.stop();
  camera.position.set(position[0]!, position[1]!, position[2]!);
  camera.lookAt({ x: target[0]!, y: target[1]!, z: target[2]! });
  controls?.setOrientation();
  camera.update();
  if (cut) renderer?.invalidateTemporalHistory();
  resetSamples();
}

function selectCameraView(id: string): void {
  if (id === "overview") {
    activeView = id;
    const framing = cooked?.framing;
    if (!framing) return;
    const c = framing.center;
    const r = framing.radius;
    camera.fovDegrees = 45;
    camera.shiftX = 0;
    camera.shiftY = 0;
    setCamera([c[0] - r * 1.15, c[1] + r * 0.85, c[2] + r * 1.15], c);
    panel?.invalidate();
    return;
  }
  if (!meta) throw new Error("Missing source metadata");
  const { view, shiftNdc } = sourceCamera(meta, id);
  activeView = id;
  camera.fovDegrees = view.fovDegrees;
  camera.near = view.near;
  camera.far = view.far;
  camera.shiftX = shiftNdc[0];
  camera.shiftY = shiftNdc[1];
  setCamera(view.position, view.target);
  panel?.invalidate();
}

function resize(): void {
  if (!initialized || closing || !renderer) return;
  const bounds = canvas.parentElement!.getBoundingClientRect();
  if (!meta) return;
  const gate = sourceFrame(meta, bounds.width, bounds.height);
  Object.assign(canvas.style, { position: "absolute", inset: "0", margin: "auto", width: gate.width + "px", height: gate.height + "px" });
  renderer.resize(gate.width, gate.height);
  camera.aspect = gate.aspect;
  camera.update();
}

function report() {
  const active = initialized ? renderer : undefined;
  const capturedFrames = active ? readDevToolsFrames(active.devtools) : [];
  const gpu = active
    ? capturedFrames
        .map((frame) => nativeScopeSummary(active.devtools, frame))
        .filter((scope) => scope.commandSpanMs !== null)
    : [];
  return {
    schema: "blender-scene-showcase-v1",
    sceneId: sceneSpec.id,
    ready,
    closing,
    phase,
    failure,
    frame: active?.frame_count ?? 0,
    sceneInput: host.evidence(),
    source: meta ? { ...sourceLighting(meta), projection: activeView && activeView !== "overview" ? sourceCamera(meta, activeView).differences : ["overview"] } : null,
    elapsedMs: performance.now() - started,
    meta,
    gpuErrors: [...gpuErrors],
    camera: { position: [camera.position.x, camera.position.y, camera.position.z], fov: camera.fovDegrees },
    gi: active?.transportAvailability(scene) ?? null,
    refinement: active?.sceneRefinementEvidence(scene) ?? null,
    geometry: active ? geometryProductGpuBudgetEvidence(active.device) : null,
    accounting: active?.graphics.resource_accounting.snapshot(true) ?? null,
    timing: {
      renderCallMs: percentile(cpu),
      framesPerSecond: intervals.length ? (1000 * intervals.length) / intervals.reduce((s, v) => s + v, 0) : null,
      completeCommandGpuMs: percentile(
        gpu.flatMap((scope) => (scope.commandSpanMs === null ? [] : [scope.commandSpanMs]))
      )
    }
  };
}

function fail(error: unknown): void {
  loader.fail(error);
  if (closing) return;
  if (error instanceof Error) {
    failure = error.stack ?? error.message;
  } else if (typeof error === "object" && error !== null && "message" in error && typeof (error as { message: unknown }).message === "string") {
    const name = (error as { constructor?: { name?: string } }).constructor?.name ?? "Error";
    failure = `${name}: ${(error as { message: string }).message}`;
  } else {
    failure = String(error);
  }
  panel?.showError(failure);
  console.error(failure);
  void release().catch(console.error);
}

function release(): Promise<void> {
  return (releasePromise ??= releaseAll());
}

async function releaseAll(): Promise<void> {
  detachHost?.();
  loader.cancel();
  closing = true;
  panel?.dispose();
  panel = undefined;
  ready = false;
  cancelAnimationFrame(frameId);
  resizeObserver?.disconnect();
  pacing?.dispose();
  controls?.dispose();
  disposeDevTools?.();
  abort.abort(new Error("Blender scene released"));
  const active = renderer;
  try {
    if (active && initialized && !active.deviceLost) {
      await active.releaseScene(scene);
      await active.device.queue.onSubmittedWorkDone();
    } else {
      active?.destroy();
    }
    await cooked?.dispose();
    cooked = undefined;
  } finally {
    active?.destroy();
    closeSourceMaterials?.();
    closeSourceMaterials=undefined;
    initialized = false;
  }
}

function buildPanel(): void {
  panel = new ExampleDebugPanel({
    title: sceneSpec.title,
    subtitle: `${sceneSpec.subtitle} · Standard 0.67× TSR v2`
  });

  const sceneFolder = panel.group("相机", "Blender 场景切换", true);
  panel.bind(sceneFolder, {
    label: "当前场景",
    read: () => sceneSpec.id,
    write: (nextId) => {
      if (nextId === sceneSpec.id) return;
      const nextUrl = new URL(location.href);
      nextUrl.searchParams.set("scene", String(nextId));
      nextUrl.searchParams.delete("view");
      location.assign(nextUrl.href);
    },
    options: {
      options: BLENDER_SCENES.map((s) => ({ value: s.id, label: `${s.id} · ${s.title.split("·")[0]!.trim()}` }))
    }
  });
  if (meta?.exportStats) {
    panel.note(
      sceneFolder,
      `源模型：${meta.blendFile} · ${meta.exportStats.uniqueMeshes} 唯一网格 / ${meta.exportStats.exportedInstances} 实例 / ${(meta.exportStats.exportedTriangles / 1e6).toFixed(2)}M 面`
    );
  }

  const cameraChoices = [
    ...(meta?.cameras ?? []).map((c) => ({
      value: c.id,
      label: c.active ? `${c.label}（默认）` : c.label
    })),
    { value: "overview", label: "全局俯瞰 (Overview)" }
  ];

  mountLibraryPanel({
    id: `blender-${sceneSpec.id}`,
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
      choices: cameraChoices,
      read: () => activeView,
      write: (v) => selectCameraView(v)
    },
    resetCamera: () => selectCameraView(meta?.cameras[0]?.id ?? "overview"),
    release,
    report,
    framing: () => cooked?.framing
  });

  const diagFolder = panel.group("诊断", "流式与性能概览", false);
  const diagNote = panel.note(diagFolder, "等待统计…");
  panel.onRefresh(
    () => {
      if (closing || !renderer) return;
      const s = report();
      const firstFrame = s.refinement?.firstCompletedAtMs;
      elapsedEl.textContent =
        firstFrame == null
          ? `启动 ${Math.round(s.elapsedMs / 1000)} s`
          : `首帧 ${((firstFrame - started) / 1000).toFixed(1)} s`;
      if (s.refinement?.phase === "view-settled") setPhase("当前视角已就绪");
      const mib = (v: number | undefined) => (v === undefined ? "--" : `${(v / 1024 ** 2).toFixed(1)} MiB`);
      diagNote.textContent = [
        `FPS ${s.timing.framesPerSecond?.toFixed(1) ?? "--"} · CPU p50 ${s.timing.renderCallMs?.p50.toFixed(2) ?? "--"} ms`,
        `几何 ${mib(s.geometry?.totalBytes)} · 总账 ${mib(s.accounting?.totalBytes)}`,
        `Transport ${s.gi?.complete ? "available" : (s.gi ? [...s.gi.missing, ...s.gi.pending].join(", ") : "not initialized")}`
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

  // Pure EEngine `preset: "standard"` defaults with zero ad-hoc overrides.
  renderer = new Renderer(
    host.configure({
      preset: "standard",
      geometryProducts: {
        metadataBytes: RESOURCE_BUDGET.metadataBytes,
        residency: {
          requestedProfile: "auto",
          configuredCapacityBytes: RESOURCE_BUDGET.geometryCapacityBytes
        }
      },
      imageTextureKernels: kernels,
      requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
      devtoolsBudget: DEMO_CAPTURE_BUDGET
    })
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

  const assetBase = new URL(`./assets/${sceneSpec.id}/`, location.href);
  const infoRes = await fetch(new URL("scene-info.json", assetBase), { signal: abort.signal });
  if (!infoRes.ok) {
    throw new Error(
      `场景 ${sceneSpec.id} 尚未离线烹饪（HTTP ${infoRes.status}）。请运行：npm --prefix examples run cook:blender -- ${sceneSpec.id}`
    );
  }
  meta = (await infoRes.json()) as BlenderSceneMeta;
  if (meta.sceneId !== sceneSpec.id) throw new Error("Blender scene identity mismatch");
  let portalMaterials: ReturnType<typeof bindAuthoredPortalProduct> | undefined;
  let sourceMaterials: Awaited<ReturnType<typeof bindSourceMaterialProduct>>["materials"] | undefined;
  let portalRelease: ReturnType<typeof loadAssetRelease> | undefined;
  if (meta.directionalPortalProfiles?.length || meta.sourceIssues?.some(x => x.startsWith("material-face-dependent-emission-unresolved:"))) {
    if (!meta.directionalPortalProfiles?.length || !meta.authoredPortalBinding)
      throw new Error("UNRESOLVED_DIRECTIONAL_EMISSION: missing authenticated source/product binding");
    const plan = planAuthoredPortals(meta.directionalPortalProfiles);
    const variantNames = new Set(plan.variants.map(v=>v.exportMaterial));
    const unresolvedPrefix="material-face-dependent-emission-unresolved:";
    if (meta.sourceIssues?.some(x=>x.startsWith(unresolvedPrefix)&&!variantNames.has(x.slice(unresolvedPrefix.length))))
      throw new Error("UNRESOLVED_DIRECTIONAL_EMISSION: unknown source face-dependent material");
    portalRelease=loadAssetRelease(new URL("cooked/release.json",assetBase).href,abort.signal);
    const source = await portalRelease;
    try {
      if(source.product.source.sha256!==meta.cook?.source?.sha256)throw new Error("Authored portal release source mismatch");
      portalMaterials=bindAuthoredPortalProduct(plan,meta.authoredPortalBinding,{releaseId:source.release.root.releaseId,
        sourceSha256:source.product.source.sha256,materialId:source.product.material});
      const variantNodes=new Map<string,string>();
      const boundProfiles=new Map<string,import("../../engine/src/material/InternalAuthoredDirectionalSky.ts").AuthoredDirectionalSky>();
      const placements=new Map<number,string>();
      const boundMaterials=new Map(portalMaterials);
      for(const n of plan.nodes){
        // A product material variant must uniquely identify its original placement;
        // a cloned/runtime instance is separately identified by actual row lineage.
        if(variantNodes.has(n.variant))throw new Error("UNRESOLVED_DIRECTIONAL_EMISSION: shared source placement variant");
        variantNodes.set(n.variant,n.nodeName);
        const placement=meta.authoredPortalBinding.placements.find(p=>p.nodeName===n.nodeName)!;
        const slot=placement.productMaterials[0]!, variant=boundMaterials.get(slot)!;
        const key=source.release.root.releaseId+":"+placement.instanceId+":"+slot;
        const profile=Object.freeze({...variant.profile,key:variant.profile.key+":"+key,sourceGeometryIdentity:key});
        boundMaterials.set(slot,{...variant,profile});boundProfiles.set(n.nodeName,profile);placements.set(placement.instanceId,key);
      }
      portalMaterials=boundMaterials;
      registerAuthoredEmitterPlacements(source,placements);
      for(const p of plan.rects){
        const light=new RectAreaLight();light.name=p.identity;light.width=p.width;light.height=p.height;
        light.position.set(...p.position);orientNodePlusZ(light,p.direction,p.right);
        light.areaRole="direct";light.casts_shadow=true;light.twoSided=false;light.radiance=1;
        setInternalAuthoredDirectionalEmitter(light,{profile:boundProfiles.get(p.nodeName)!,geometryIdentity:p.identity,corners:p.corners,authoredNormal:p.normal,sourceTriangleIndices:p.sourceTriangleIndices});
        scene.add(light);
      }
    } catch (error) { await source.close(); throw error; }
  }
  if (meta.sourceMaterialContracts?.length) {
    if (!meta.sourceMaterialBinding) throw new Error("Missing authenticated source material product mapping");
    portalRelease ??= loadAssetRelease(new URL("cooked/release.json",assetBase).href,abort.signal);
    const source=await portalRelease;
    try {
      if(source.product.source.sha256!==meta.cook?.source?.sha256)throw new Error("Source material release source mismatch");
      const bound=await bindSourceMaterialProduct(meta.sourceMaterialContracts,meta.sourceMaterialBinding,{
        releaseId:source.release.root.releaseId,sourceSha256:source.product.source.sha256,materialId:source.product.material
      },meta.authoredHeightProducts??[],assetBase,abort.signal);
      sourceMaterials=bound.materials;closeSourceMaterials=bound.close;
    } catch(error){await source.close();throw error;}
  }
  await applyBlenderSceneLighting(meta, assetBase);

  cooked = await loadCookedScene(
    renderer,
    scene,
    new URL("cooked/", assetBase).href,
    abort.signal,
    setPhase,
    RESOURCE_BUDGET.geometryCapacityBytes,
    (portalMaterials||sourceMaterials) && ((materials,slot) => {
      const variant=slot===undefined?undefined:portalMaterials?.get(slot);
      const source=slot===undefined?undefined:sourceMaterials?.get(slot);
      if(variant&&source)throw new Error("Conflicting authored material contracts");
      if(variant) for(const material of materials) configureAuthoredPortalMaterial(material,variant.profile,variant.cameraVisible);
      if(source) for(const material of materials) applySourceMaterialProduct(material,source);
    }),
    undefined,undefined,undefined,undefined,portalRelease
  );
  if (closing) return;

  controls = new FirstPersonControls(camera, canvas);
  controls.movementSpeed = 3;
  controls.lookSpeed = 0.15;
  controls.dampingFactor = 0.35;
  controls.enableSpeedWheel = true;
  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas.parentElement!);
  resize();
  selectCameraView(activeView || meta.cameras[0]?.id || "overview");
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
  pacing.setVisible(document.visibilityState === "visible");
  renderer.onFrameFinished.add(() => {
    if (closing || !renderer) return;
    const now = performance.now();
    pacing?.submitted(now);
    if (previousSubmit !== null) append(intervals, now - previousSubmit);
    previousSubmit = now;
  });
  renderer.onFrameAvailable.add(() => {
    if (!closing && document.visibilityState === "visible") pacing?.ready(performance.now());
  });

  const animate = () => {
    if (closing) return;
    try {
      pacing!.raf(performance.now());
    } catch (error) {
      fail(error);
    }
    if (!closing) frameId = requestAnimationFrame(animate);
  };
  detachHost = host.attach();
  ready = true;
  frameId = requestAnimationFrame(animate);
  const hideUi = query.get("ecp") === "1" || query.get("hud") === "0";
  if (hideUi) {
    document.getElementById("loading")!.style.display = "none";
  } else {
    if (query.get("devtools") !== "0") disposeDevTools = await mountDemoDevTools(renderer);
    if (closing) {
      disposeDevTools?.();
      return;
    }
    buildPanel();
  }
  setPhase("场景已加载");
}

Object.assign(window, {
  blenderDemo: { report, release, setCamera, selectCameraView, scene, sceneSpec }
});
Object.assign(window, {
  rendererDevTools: createDevToolsHost({
    renderer: () => renderer,
    report,
    release,
    observations: () => ({ cpu, intervals }),
    resetSamples,
    setCamera: (position, target, cut) => setCamera(position, target, cut),
    closeView: () => selectCameraView("overview")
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
