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

type Vec3 = readonly [number, number, number];

interface BlenderCameraMeta {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly position: Vec3;
  readonly target: Vec3;
  readonly fovDegrees: number;
  readonly near: number;
  readonly far: number;
}

interface BlenderLightMeta {
  readonly name: string;
  readonly type: "point" | "spot" | "rect";
  readonly position: Vec3;
  readonly direction?: Vec3;
  readonly right?: Vec3;
  readonly up?: Vec3;
  readonly width?: number;
  readonly height?: number;
  readonly color: Vec3;
  readonly intensity: number;
  readonly angle?: number;
  readonly penumbra?: number;
  readonly radius?: number;
}

interface BlenderSceneMeta {
  readonly sceneId: string;
  readonly blendFile: string;
  readonly blenderVersion?: string;
  readonly sun?: {
    readonly name: string;
    readonly directionToSun: Vec3;
    readonly color: Vec3;
    readonly energy: number;
  } | null;
  readonly world?: {
    readonly kind: string;
    readonly directionToSun?: Vec3;
    readonly sunElevationDeg?: number;
  };
  readonly lights: readonly BlenderLightMeta[];
  readonly cameras: readonly BlenderCameraMeta[];
  readonly exportStats?: {
    readonly uniqueMeshes: number;
    readonly exportedInstances: number;
    readonly exportedTriangles: number;
    readonly glbBytes: number;
  };
}

const DEFAULT_SUN_SPECTRUM: Vec3 = [1.474, 1.8504, 1.91198];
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

function applyBlenderSceneLighting(info: BlenderSceneMeta): void {
  // Keep pure EEngine PhysicalEnvironment defaults (skyLuminanceScale = 1, default solar spectrum 1.0x),
  // only orienting the physical sun direction to match the .blend's sun/Nishita sky angle.
  const sunDir = info.sun?.directionToSun ?? info.world?.directionToSun;
  if (sunDir) {
    scene.physical_environment.setSun(sunDir, DEFAULT_SUN_SPECTRUM);
  }

  for (const lightSpec of info.lights) {
    if (lightSpec.type === "point") {
      const p = new PointLight();
      p.name = lightSpec.name;
      p.color.set(lightSpec.color[0], lightSpec.color[1], lightSpec.color[2], 1);
      p.intensity = lightSpec.intensity;
      p.distance = Math.max(15, Math.sqrt(Math.max(1, lightSpec.intensity) * 24));
      p.casts_shadow = true;
      p.position.set(lightSpec.position[0], lightSpec.position[1], lightSpec.position[2]);
      scene.add(p);
    } else if (lightSpec.type === "spot") {
      const s = new SpotLight();
      s.name = lightSpec.name;
      s.color.set(lightSpec.color[0], lightSpec.color[1], lightSpec.color[2], 1);
      s.intensity = lightSpec.intensity;
      s.angle = lightSpec.angle ?? 0.6;
      s.penumbra = lightSpec.penumbra ?? 0.3;
      s.distance = Math.max(20, Math.sqrt(Math.max(1, lightSpec.intensity) * 30));
      s.casts_shadow = true;
      s.position.set(lightSpec.position[0], lightSpec.position[1], lightSpec.position[2]);
      if (lightSpec.direction) orientNodePlusZ(s, lightSpec.direction);
      scene.add(s);
    } else if (lightSpec.type === "rect") {
      const r = new RectAreaLight();
      r.name = lightSpec.name;
      r.width = lightSpec.width ?? 1;
      r.height = lightSpec.height ?? 1;
      r.color.set(lightSpec.color[0], lightSpec.color[1], lightSpec.color[2], 1);
      r.intensity = lightSpec.intensity;
      r.distance = Math.max(20, Math.max(r.width, r.height) * 4);
      r.casts_shadow = true;
      r.position.set(lightSpec.position[0], lightSpec.position[1], lightSpec.position[2]);
      if (lightSpec.direction) orientNodePlusZ(r, lightSpec.direction, lightSpec.right);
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
  activeView = id;
  if (id === "overview") {
    const framing = cooked?.framing;
    if (!framing) return;
    const c = framing.center;
    const r = framing.radius;
    camera.fovDegrees = 45;
    setCamera([c[0] - r * 1.15, c[1] + r * 0.85, c[2] + r * 1.15], c);
    panel?.invalidate();
    return;
  }
  const hit = meta?.cameras.find((c) => c.id === id) ?? meta?.cameras[0];
  if (hit) {
    camera.fovDegrees = hit.fovDegrees;
    camera.near = Math.max(0.02, hit.near);
    camera.far = Math.max(500, hit.far);
    setCamera(hit.position, hit.target);
    panel?.invalidate();
    return;
  }
  selectCameraView("overview");
}

function resize(): void {
  if (!initialized || closing || !renderer) return;
  const bounds = canvas.parentElement!.getBoundingClientRect();
  renderer.resize(Math.max(1, Math.round(bounds.width)), Math.max(1, Math.round(bounds.height)));
  camera.aspect = renderer.aspect_ratio;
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
    elapsedMs: performance.now() - started,
    meta,
    gpuErrors: [...gpuErrors],
    camera: { position: [camera.position.x, camera.position.y, camera.position.z], fov: camera.fovDegrees },
    gi: active?.globalIlluminationEvidence(scene) ?? null,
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
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  panel?.showError(failure);
  console.error(error);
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
  applyBlenderSceneLighting(meta);

  cooked = await loadCookedScene(
    renderer,
    scene,
    new URL("cooked/", assetBase).href,
    abort.signal,
    setPhase,
    RESOURCE_BUDGET.geometryCapacityBytes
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
  disposeDevTools = await mountDemoDevTools(renderer);
  if (closing) {
    disposeDevTools();
    return;
  }
  buildPanel();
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
