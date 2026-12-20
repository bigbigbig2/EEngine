// Render diagnostics v3 proving ground (L3): sun + VSM only. GI, AO, SSSR, bloom and temporal upscaling are off
// so the sun visibility product is the only effect under test. Geometry is solid boxes (no thin sheets, no
// alpha) so the T0 analytic oracle is exact. Automation hook: window.provingGround (see
// tools/diagnostics/browser/adapters.mjs). Not a gallery example: no example.json on purpose.
import { ExampleLoadingScreen } from "../../../shared/loading-screen.ts";
import { mountRangeHud } from "../../../shared/range-hud.ts";
import { AO_DEMO_PRESET } from "../../../shared/ao-preset.ts";
import { SSSR_KITCHEN_PRESET } from "../../../shared/sssr-preset.ts";
import { VSM_DEMO_PRESET } from "../../../shared/vsm-controls.ts";
import { BoxGeometry, Mesh, PerspectiveCamera, Renderer, Scene, StandardMaterial } from "../../../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../../../engine/src/render/gi/GlobalIlluminationSettings.ts";

type Triple = readonly [number, number, number];
interface Pose {
  readonly position: Triple;
  readonly target: Triple;
}

const query = new URLSearchParams(location.search);
const paused = query.has("paused");
const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;

const VIEWS: Readonly<Record<string, Pose>> = Object.freeze({
  overview: { position: [7.5, 6.0, 9.0], target: [0.0, 0.6, 0.0] },
  pillars: { position: [2.6, 1.6, 4.2], target: [1.2, 0.0, 0.6] },
  table: { position: [-1.2, 1.2, 4.6], target: [-2.4, 0.3, 1.6] },
  slant: { position: [4.8, 2.2, -0.6], target: [2.6, 0.4, -3.0] },
  grazing: { position: [-6.5, 0.35, 5.5], target: [0.0, 0.0, 0.0] },
  wall: { position: [0.5, 1.4, 2.2], target: [0.0, 0.8, -4.0] }
});

function material(name: string, color: Triple, roughness = 0.85): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = name;
  mat.diffuse_color.set(color[0], color[1], color[2], 1);
  mat.roughness_factor = roughness;
  mat.metallic_factor = 0;
  return mat;
}

function buildScene(): { scene: Scene; meshCount: number } {
  const scene = new Scene();
  const box = new BoxGeometry(1, 1, 1);
  const floorMat = material("Floor matte", [0.62, 0.62, 0.6]);
  const greyMat = material("Occluder grey", [0.45, 0.46, 0.5]);
  const warmMat = material("Occluder warm", [0.7, 0.5, 0.35]);
  let meshCount = 0;
  const add = (name: string, size: Triple, pos: Triple, mat: StandardMaterial, quat?: readonly [number, number, number, number]) => {
    const mesh = Mesh.from(box, mat);
    mesh.name = name;
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.localTransform.scale.set(size[0], size[1], size[2]);
    if (quat) mesh.localTransform.quaternion.set(quat[0], quat[1], quat[2], quat[3]);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
  };
  // Floor and back wall: large receivers.
  add("Floor", [24, 0.2, 24], [0, -0.1, 0], floorMat);
  add("Back wall", [10, 3, 0.2], [0, 1.5, -4.2], floorMat);
  // Cube with sharp corners: straight edges and a contact line.
  add("Cube", [1, 1, 1], [-3.2, 0.5, -0.4], greyMat);
  // Thin pillars: sub-texel occluders at distance (VSM page resolution stress).
  for (let k = 0; k < 6; k++) add(`Pillar ${k}`, [0.06, 2.4, 0.06], [0.6 + k * 0.35, 1.2, 0.2 - k * 0.12], warmMat);
  // Table: overhang with four legs, contact shadows and a floating slab shadow.
  add("Table top", [1.8, 0.06, 1.0], [-2.4, 0.9, 1.6], warmMat);
  for (const [dx, dz] of [[-0.8, -0.42], [0.8, -0.42], [-0.8, 0.42], [0.8, 0.42]] as const) {
    add(`Table leg ${dx},${dz}`, [0.06, 0.87, 0.06], [-2.4 + dx, 0.435, 1.6 + dz], warmMat);
  }
  // Slanted wall (rotated 35 deg about X, 30 deg about Y): oblique edges and self-shadow terminator.
  const ax = (35 * Math.PI) / 360, ay = (30 * Math.PI) / 360;
  const qx: [number, number, number, number] = [Math.sin(ax), 0, 0, Math.cos(ax)];
  const qy: [number, number, number, number] = [0, Math.sin(ay), 0, Math.cos(ay)];
  const q: [number, number, number, number] = [
    qy[3] * qx[0] + qy[0] * qx[3] + qy[1] * qx[2] - qy[2] * qx[1],
    qy[3] * qx[1] - qy[0] * qx[2] + qy[1] * qx[3] + qy[2] * qx[0],
    qy[3] * qx[2] + qy[0] * qx[1] - qy[1] * qx[0] + qy[2] * qx[3],
    qy[3] * qx[3] - qy[0] * qx[0] - qy[1] * qx[1] - qy[2] * qx[2]
  ];
  add("Slanted wall", [2.6, 1.6, 0.12], [2.6, 0.9, -2.8], greyMat, q);
  return { scene, meshCount };
}

function sunDirection(elevationDeg: number, azimuthDeg: number): [number, number, number] {
  const e = (elevationDeg * Math.PI) / 180, a = (azimuthDeg * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

const loader = new ExampleLoadingScreen({ name: document.title, mode: "procedural", scene: () => scene });
const { scene, meshCount } = buildScene();
const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 120;
camera.fovDegrees = 48;

let renderer: Renderer | undefined;
let ready = false;
let failure: string | null = null;
let sun: [number, number] = [45, 60];
let activeViewId = (query.get("view") && query.get("view")! in VIEWS ? query.get("view")! : "overview");
let activeSunPreset = "45,60";
let isPaused = paused;
const gpuErrors: string[] = [];

function setSun(elevationDeg: number, azimuthDeg: number): void {
  sun = [elevationDeg, azimuthDeg];
  scene.physical_environment.setSource("physical");
  scene.physical_environment.setSolarEnabled(true);
  scene.physical_environment.setSun(sunDirection(elevationDeg, azimuthDeg), [3.7, 4.6, 4.8]);
  scene.physical_environment.setSkyLuminanceScale(1.2);
}

function setCamera(position: readonly number[], target: readonly number[], cut = true): void {
  camera.position.set(position[0]!, position[1]!, position[2]!);
  camera.lookAt({ x: target[0]!, y: target[1]!, z: target[2]! });
  camera.update();
  if (cut) renderer?.invalidateTemporalHistory();
}

function resize(): void {
  if (!renderer) return;
  const width = Math.max(320, window.innerWidth), height = Math.max(240, window.innerHeight);
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function frames(count = 1, dt = 1 / 60): void {
  if (!ready || !renderer) throw new Error("frames requires a ready proving ground");
  for (let i = 0; i < count; i++) {
    camera.update();
    renderer.render(scene, camera, dt);
  }
}

function report() {
  return { ready, failure, frame: renderer?.frame_count ?? 0, sun, meshCount, gpuErrors: [...gpuErrors] };
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!navigator.gpu || !context) throw new Error("当前浏览器不支持 WebGPU");
  renderer = new Renderer({
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { ...AO_DEMO_PRESET, enabled: false },
    screenSpaceReflections: { ...SSSR_KITCHEN_PRESET, enabled: false },
    globalIllumination: globalIlluminationSettings({ enabled: false, profile: "performance" }),
    autoExposure: false,
    fixedExposure: 3.2,
    renderScale: 1
  });
  await loader.initialize(renderer, { context });
  renderer.device.addEventListener("uncapturederror", (event) => {
    gpuErrors.push(event.error.message);
  });
  // Same VSM configuration as gi-lab so findings transfer to the seed scene.
  renderer.setVsmSettings({ ...VSM_DEMO_PRESET, depthBiasTexels: 2.5, angularBiasTexels: 0.35, dirtyPageBudget: 256 });
  renderer.bloom_enabled = false;
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.devtools.setMode("off");
  setSun(sun[0], sun[1]);
  resize();
  await loader.prepare(renderer, scene);
  const initial = VIEWS[activeViewId] ?? VIEWS.overview!;
  setCamera(initial.position, initial.target, true);
  ready = true;
  phaseEl.textContent = "Ready";
  const SUN_VIEW_LABELS: Record<string, string> = {
    overview: "1. 全景总览 (overview)",
    pillars: "2. 亚像素细柱排 (pillars)",
    table: "3. 悬挑桌面与细桌腿接触影 (table)",
    slant: "4. 35°×30° 斜切墙终结线 (slant)",
    grazing: "5. 低掠射角接收面 (grazing)",
    wall: "6. 背景墙垂直投射 (wall)"
  };
  mountRangeHud({
    badge: "L3 专项",
    title: "太阳 VSM 阴影边缘真值靶场",
    caseId: "pg-l3-sun-shadow-edge",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: 3.2,
    builtins: { gi: false, ao: false, sssr: false, vsm: true, autoExposure: false },
    views: Object.keys(VIEWS).map((id, i) => ({ id, label: SUN_VIEW_LABELS[id] ?? id, shortcut: String(i + 1) })),
    getCurrentView: () => activeViewId,
    onSelectView: (id) => {
      const v = VIEWS[id];
      if (!v) return;
      activeViewId = id;
      setCamera(v.position, v.target, true);
    },
    presets: [
      { id: "45,60", label: "标准太阳 (仰角45° 方位60°)" },
      { id: "18,125", label: "低角度长斜影 (18° / 125°)" },
      { id: "72,20", label: "近天顶陡峭影 (72° / 20°)" },
      { id: "8,240", label: "极低掠射夕阳 (8° / 240°)" }
    ],
    getCurrentPreset: () => activeSunPreset,
    onSelectPreset: (id) => {
      activeSunPreset = id;
      const [el, az] = id.split(",").map(Number);
      setSun(el!, az!);
      renderer?.invalidateTemporalHistory();
    },
    isPaused: () => isPaused,
    onTogglePause: (next) => { isPaused = next; },
    onStepFrame: () => frames(1),
    extraCommands: [
      { label: "运行 T0 解析阳光可见性对账", command: "node tools/diagnostics/run.mjs --case pg-l3-sun-shadow-edge" }
    ]
  });
  if (!paused) {
    const loop = () => {
      requestAnimationFrame(loop);
      if (!isPaused) frames(1);
    };
    requestAnimationFrame(loop);
  }
}

Object.assign(window, {
  provingGround: { report, setCamera, setSun, frames, views: VIEWS }
});
window.addEventListener("resize", resize);
start().catch((error: unknown) => {
  failure = error instanceof Error ? error.message : String(error);
  loader.fail(error);
  phaseEl.textContent = failure;
  console.error(error);
});
