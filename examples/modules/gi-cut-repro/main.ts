/**
 * GI camera-cut repro (Sponza "atrium -> arcade" corruption).
 *
 * Every feature is chosen once, at construction, from the URL, so no runtime
 * toggle (some of which currently throw) is needed to bisect:
 *   ?gi=0|1  vsm=0|1  ao=0|1  ssr=0|1  hzb=0|1  profile=performance|quality
 *   exposure=fixed|auto  fixedExposure=5  sky=3  sun=2.2
 * Automation: window.giRepro.{view(name), run({dwellMs, settleMs}), capture(), renderer}.
 */
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { mountRangeHud } from "../../shared/range-hud.ts";
import { FirstPersonControls, PerspectiveCamera, Renderer } from "../../../engine/src/index.ts";
import { AO_DEMO_PRESET } from "../../shared/ao-preset.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";
import { VSM_DEMO_PRESET } from "../../shared/vsm-controls.ts";
import { calendarSunDirection } from "../../shared/sun-calendar.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { SPONZA_EXPOSURE } from "../../integrated/sponza/preset.ts";
import { createCourtyardScene, REPRO_VIEWS, type ReproView } from "./scene.ts";

const query = new URLSearchParams(location.search);
const flag = (key: string, fallback = true): boolean => (query.get(key) ?? (fallback ? "1" : "0")) !== "0";
const config = Object.freeze({
  gi: flag("gi"),
  vsm: flag("vsm"),
  ao: flag("ao"),
  ssr: flag("ssr"),
  hzb: flag("hzb"),
  profile: (query.get("profile") ?? "performance") as "performance" | "quality",
  autoExposure: (query.get("exposure") ?? "fixed") === "auto",
  fixedExposure: Number(query.get("fixedExposure") ?? 5),
  sky: Number(query.get("sky") ?? 3),
  sun: Number(query.get("sun") ?? 2.2)
});

const canvas = document.getElementById("viewport") as HTMLCanvasElement;
const status = document.getElementById("phase")!;
const loader = new ExampleLoadingScreen({ name: document.title, mode: "procedural", scene: () => scene });
const { scene, meshes } = createCourtyardScene();
const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 200;
camera.fovDegrees = 45;
let renderer: Renderer | undefined;
let controls: FirstPersonControls | undefined;
let running = false;
let lastTime = performance.now();
let currentView: ReproView = "atrium";

function view(name: ReproView): void {
  const v = REPRO_VIEWS[name];
  if (!v) throw new Error(`Unknown view ${name}`);
  controls?.stop();
  camera.position.set(v.position[0]!, v.position[1]!, v.position[2]!);
  camera.lookAt({ x: v.target[0]!, y: v.target[1]!, z: v.target[2]! });
  controls?.setOrientation();
  camera.update();
  renderer?.invalidateTemporalHistory();
  currentView = name;
  status.textContent = `view: ${name}`;
}

function resize(): void {
  if (!renderer) return;
  const width = Math.max(320, window.innerWidth);
  const height = Math.max(240, window.innerHeight);
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
}

function frame(time: number): void {
  requestAnimationFrame(frame);
  if (!running || !renderer) return;
  const delta = Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
  lastTime = time;
  controls?.update(delta);
  camera.update();
  renderer.render(scene, camera, delta);
}

/** Downscaled JPEG of the presented canvas (read inside a rAF so it is not cleared). */
async function capture(width = 480): Promise<string> {
  const url = await new Promise<string>((resolve) =>
    requestAnimationFrame(() => setTimeout(() => resolve(canvas.toDataURL("image/png")), 0))
  );
  const image = new Image();
  image.src = url;
  await image.decode();
  const scaled = document.createElement("canvas");
  scaled.width = width;
  scaled.height = Math.round((width * canvas.height) / canvas.width);
  scaled.getContext("2d")!.drawImage(image, 0, 0, scaled.width, scaled.height);
  return scaled.toDataURL("image/jpeg", 0.7);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The reported sequence: settle in the arcade directly (reference), then dwell
 * in the atrium and cut back to the arcade (suspect). Returns both captures.
 */
async function run(options: { dwellMs?: number; settleMs?: number } = {}): Promise<Record<string, string>> {
  const dwell = options.dwellMs ?? 7000;
  const settle = options.settleMs ?? 6000;
  view("arcade");
  await wait(settle);
  const reference = await capture();
  view("atrium");
  await wait(dwell);
  const atrium = await capture();
  view("arcade");
  await wait(settle);
  const afterCut = await capture();
  return { reference, atrium, afterCut };
}

async function start(): Promise<void> {
  const context = canvas.getContext("webgpu");
  if (!navigator.gpu || !context) throw new Error("WebGPU unavailable");
  renderer = new Renderer({
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
    enableVsm: config.vsm,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { ...AO_DEMO_PRESET, enabled: config.ao },
    screenSpaceReflections: { ...SSSR_KITCHEN_PRESET, enabled: config.ssr },
    globalIllumination: { enabled: config.gi, profile: config.profile },
    autoExposure: config.autoExposure,
    fixedExposure: config.fixedExposure,
    exposure: SPONZA_EXPOSURE.settings,
    renderScale: 1
  });
  await loader.initialize(renderer, { context });
  if (config.vsm) renderer.setVsmSettings(VSM_DEMO_PRESET);
  renderer.packed_visibility_hzb_enabled = config.hzb;
  renderer.bloom_enabled = false;
  renderer.devtools.setMode("off");
  const sun = calendarSunDirection({ dayOfYear: 44, timeOfDay: 13, latitude: 35, longitude: 0 });
  scene.physical_environment.setSun(sun.direction, [1.474 * config.sun, 1.8504 * config.sun, 1.91198 * config.sun]);
  scene.physical_environment.setSkyLuminanceScale(config.sky);
  resize();
  await loader.prepare(renderer, scene);
  controls = new FirstPersonControls(camera, canvas);
  controls.movementSpeed = 3;
  controls.lookSpeed = 0.15;
  view(((query.get("view") && query.get("view")! in REPRO_VIEWS ? query.get("view") : "atrium") as ReproView));
  running = true;
  if (query.get("ecp") !== "1" && query.get("hud") !== "0") {
    const oldBar = document.getElementById("repro-bar");
    if (oldBar) oldBar.style.display = "none";
  }
  mountRangeHud({
    badge: "瞬切复现",
    title: "GI Camera-Cut 稳定性靶场",
    renderer: () => renderer,
    scene: () => scene,
    defaultFixedExposure: config.fixedExposure,
    views: [
      { id: "atrium", label: "1. 中庭强阳光 (atrium)", shortcut: "1" },
      { id: "arcade", label: "2. 遮蔽回廊间接光 (arcade)", shortcut: "2" },
      { id: "upper", label: "3. 二层俯视回廊 (upper)", shortcut: "3" }
    ],
    getCurrentView: () => currentView,
    onSelectView: (id) => view(id as ReproView),
    isPaused: () => !running,
    onTogglePause: (nextPaused) => { running = !nextPaused; },
    onStepFrame: () => {
      if (renderer) {
        controls?.update(1 / 60);
        camera.update();
        renderer.render(scene, camera, 1 / 60);
      }
    },
    extraActions: [
      {
        label: "⚡ 自动执行中庭→回廊瞬切序列",
        run: async () => {
          status.textContent = "running camera-cut sequence...";
          await run({ dwellMs: 2500, settleMs: 2000 });
          status.textContent = "camera-cut sequence complete";
        }
      }
    ]
  });
  requestAnimationFrame(frame);
  status.textContent = `ready · ${meshes} meshes · ${JSON.stringify(config)}`;
}

for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-view]")) {
  button.addEventListener("click", () => view(button.dataset.view as ReproView));
}
window.addEventListener("resize", resize);
Object.assign(window, {
  giRepro: {
    config,
    view,
    run,
    capture,
    get renderer() {
      return renderer;
    },
    get scene() {
      return scene;
    },
    get currentView() {
      return currentView;
    },
    get ready() {
      return running;
    }
  }
});
void start().catch((error) => {
  loader.fail(error);
  status.textContent = `failed: ${error instanceof Error ? error.message : String(error)}`;
  console.error(error);
});
