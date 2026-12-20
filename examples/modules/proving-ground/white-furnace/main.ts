// Proving ground: white furnace (render diagnostics v3, T3 energy-conservation case; migrated from
// tools/audit/white-furnace-audit.mjs). 10 white spheres (roughness 0.05..1 x metallic 0/1) and 3 clearcoat
// spheres inside a uniform L = 1 authored environment, GI / AO / SSSR / bloom / jitter off. An energy-conserving
// BRDF with albedo 1 must reflect exactly L = 1 everywhere on every sphere. Automation hook: window.provingGround
// (see tools/diagnostics/browser/adapters.mjs). Not a gallery example: no example.json on purpose.
import { ExampleLoadingScreen } from "../../../shared/loading-screen.ts";
import { mountRangeHud } from "../../../shared/range-hud.ts";
import { Geometry, Mesh, PerspectiveCamera, Renderer, Scene, StandardMaterial, Texture, TextureImage } from "../../../../engine/src/index.ts";
import { Attribute } from "../../../../engine/src/geometry/Attribute.ts";
import { GeometryAttribute } from "../../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../../engine/src/geometry/GeometryBuilder.ts";
import { Sampler2D } from "../../../../engine/src/texture/Sampler2D.ts";
import { globalIlluminationSettings } from "../../../../engine/src/render/gi/GlobalIlluminationSettings.ts";

type Triple = readonly [number, number, number];
interface Pose {
  readonly position: Triple;
  readonly target: Triple;
}
export interface FurnaceSphere {
  readonly name: string;
  readonly roughness: number;
  readonly metallic: number;
  readonly clearcoat: number;
  readonly clearcoatRoughness: number;
  readonly center: Triple;
  readonly radius: number;
}

const query = new URLSearchParams(location.search);
const paused = query.has("paused");
const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const phaseEl = document.getElementById("phase")!;

const VIEWS: Readonly<Record<string, Pose>> = Object.freeze({
  front: { position: [0, 0, 8.2], target: [0, 0, 0] }
});

function sphereGeometry(): Geometry {
  const cols = 48, rows = 24;
  const pos: number[] = [], norm: number[] = [], uv: number[] = [], idx: number[] = [];
  for (let r = 0; r <= rows; r++) {
    const phi = (r / rows) * Math.PI;
    for (let c = 0; c <= cols; c++) {
      const th = (c / cols) * Math.PI * 2;
      const x = Math.sin(phi) * Math.cos(th), y = Math.cos(phi), z = Math.sin(phi) * Math.sin(th);
      pos.push(x, y, z);
      norm.push(x, y, z);
      uv.push(c / cols, r / rows);
    }
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c, b = a + cols + 1;
      if (r > 0) idx.push(a, a + 1, b);
      if (r < rows - 1) idx.push(a + 1, b + 1, b);
    }
  }
  const builder = new GeometryBuilder();
  builder.name = "White furnace sphere";
  builder.index = Attribute.from(new Uint32Array(idx), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(pos), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(norm), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uv), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "pg-white-furnace-sphere" }));
}

function unitEnvironment(): Texture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(0x3c00); // float16 1.0: uniform L = 1
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2;
  return Texture.from(image);
}

function buildScene() {
  const scene = new Scene();
  scene.lights.environment = unitEnvironment();
  scene.physical_environment.setSource("authored");
  scene.physical_environment.setSolarEnabled(false);
  const geometry = sphereGeometry();
  const spheres: FurnaceSphere[] = [];
  const radius = 0.48;
  [0.05, 0.25, 0.5, 0.75, 1.0].forEach((r, i) => {
    spheres.push({ name: `Dielectric r=${r}`, roughness: r, metallic: 0, clearcoat: 0, clearcoatRoughness: 0.1, center: [(i - 2) * 1.45, 1.45, 0], radius });
    spheres.push({ name: `Metal r=${r}`, roughness: r, metallic: 1, clearcoat: 0, clearcoatRoughness: 0.1, center: [(i - 2) * 1.45, 0, 0], radius });
  });
  spheres.push({ name: "Clearcoat smooth", roughness: 0.5, metallic: 0, clearcoat: 1, clearcoatRoughness: 0.05, center: [-1.45, -1.45, 0], radius });
  spheres.push({ name: "Clearcoat rough", roughness: 0.5, metallic: 0, clearcoat: 1, clearcoatRoughness: 0.5, center: [0, -1.45, 0], radius });
  spheres.push({ name: "Clearcoat metal", roughness: 0.5, metallic: 1, clearcoat: 1, clearcoatRoughness: 0.15, center: [1.45, -1.45, 0], radius });
  for (const s of spheres) {
    const mat = new StandardMaterial();
    mat.name = s.name;
    mat.diffuse_color.set(1, 1, 1, 1);
    mat.roughness_factor = s.roughness;
    mat.metallic_factor = s.metallic;
    mat.clearcoat_factor = s.clearcoat;
    mat.clearcoat_roughness_factor = s.clearcoatRoughness;
    const mesh = Mesh.from(geometry, mat);
    mesh.name = s.name;
    mesh.position.set(s.center[0], s.center[1], s.center[2]);
    mesh.localTransform.scale.set(radius, radius, radius);
    mesh.castShadow = false;
    mesh.updateMatrices();
    scene.add(mesh);
  }
  return { scene, spheres };
}

const loader = new ExampleLoadingScreen({ name: document.title, mode: "procedural", scene: () => scene });
const { scene, spheres } = buildScene();
const camera = new PerspectiveCamera();
camera.near = 0.1;
camera.far = 100;
camera.fovDegrees = 38;

let renderer: Renderer | undefined;
let ready = false;
let isPaused = paused;
let failure: string | null = null;
const gpuErrors: string[] = [];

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
  return { ready, failure, frame: renderer?.frame_count ?? 0, meshCount: spheres.length, spheres, gpuErrors: [...gpuErrors] };
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!navigator.gpu || !context) throw new Error("当前浏览器不支持 WebGPU");
  renderer = new Renderer({
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: globalIlluminationSettings({ enabled: false, profile: "performance" }),
    autoExposure: false,
    fixedExposure: 1,
    renderScale: 1
  });
  await loader.initialize(renderer, { context });
  renderer.device.addEventListener("uncapturederror", (event) => {
    gpuErrors.push(event.error.message);
  });
  renderer.bloom_enabled = false;
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.shadowVisibilityEnabled = false;
  renderer.devtools.setMode("off");
  resize();
  await loader.prepare(renderer, scene);
  const initial = VIEWS.front!;
  setCamera(initial.position, initial.target, true);
  ready = true;
  phaseEl.textContent = "Ready";
  mountRangeHud({
    badge: "T3 白炉",
    title: "13 球 BRDF 能量守恒靶场",
    caseId: "pg-t3-white-furnace",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: 1.0,
    builtins: { gi: false, ao: false, sssr: false, vsm: false, autoExposure: false },
    views: [{ id: "front", label: "1. 正交全阵列视角 (13 颗电介质/金属/清漆球)", shortcut: "1" }],
    getCurrentView: () => "front",
    onSelectView: () => setCamera(initial.position, initial.target, true),
    isPaused: () => isPaused,
    onTogglePause: (next) => { isPaused = next; },
    onStepFrame: () => frames(1),
    extraCommands: [
      { label: "运行 T3 白炉能量守恒自动化审计", command: "node tools/diagnostics/run.mjs --case pg-t3-white-furnace" }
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

(globalThis as unknown as { provingGround: unknown }).provingGround = {
  report,
  setCamera,
  frames,
  views: VIEWS,
  setLightPreset: () => {},
  setDynamics: () => {}
};
window.addEventListener("resize", resize);
start().catch((error) => {
  failure = String((error as Error)?.stack ?? error);
  phaseEl.textContent = failure;
});
