import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel, framingFromBounds } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { PANEL } from "./panel.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
import { Mesh, OrbitControls, PerspectiveCamera, Renderer } from "../../../engine/src/index.ts";
import { createBasicCubeScene } from "./scene.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "procedural",
  scene: () => scene
});
const ui = new ExampleControls(PANEL);

const element = <T extends HTMLElement>(id: string): T => {
  const value = document.getElementById(id);
  if (!value) {
    throw new Error(`Missing hello-cube element #${id}`);
  }
  return value as T;
};

const canvas = element<HTMLCanvasElement>("viewport");
const phase = element("phase");

const camera = new PerspectiveCamera();
camera.near = 0.05;
camera.far = 100;
camera.fovDegrees = 45;

const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.dampingFactor = 0.08;
orbit.minDistance = 4.5;
orbit.maxDistance = 24;
orbit.target.set(0, 0.8, 0);
camera.position.set(8.5, 6.2, 9.5);
camera.lookAt({ x: 0, y: 0.8, z: 0 });
camera.update();
orbit.reset();

let renderer: Renderer | undefined;
let disposeDevTools = () => {};
let running = false;
let disposed = false;
let lastTime = performance.now();

function setPhase(text: string): void {
  phase.textContent = text;
}

function fail(error: unknown): void {
  loader.fail(error);
  const message = error instanceof Error ? error.message : String(error);
  running = false;
  setPhase("初始化失败");
  ui.text("error", message);
  console.error(error);
}

function resize(): void {
  if (!renderer) {
    return;
  }
  const width = Math.max(320, window.innerWidth);
  const height = Math.max(240, window.innerHeight);
  renderer.resize(width, height);
  camera.aspect = width / height;
  camera.update();
  orbit.updateViewportSize();
}

function resetCameraView(): void {
  camera.position.set(8.5, 6.2, 9.5);
  camera.lookAt({ x: 0, y: 0.8, z: 0 });
  camera.update();
  orbit.target.set(0, 0.8, 0);
  orbit.reset();
  renderer?.invalidateTemporalHistory();
}

function frame(time: number): void {
  if (disposed) {
    return;
  }
  requestAnimationFrame(frame);
  if (!running || !renderer) {
    return;
  }

  const delta = Math.min(Math.max((time - lastTime) / 1000, 0), 0.1);
  lastTime = time;
  orbit.update(delta);
  if (allowPanelFrame(renderer)) renderer.render(scene, camera, delta);
}

const { scene, cube, metadata } = createBasicCubeScene();
let extra: Mesh | undefined;
ui.onAction("move-cube", () => {
  cube.position.x = cube.position.x === 0 ? 1.5 : 0;
});
ui.onAction("toggle-cube", () => {
  if (extra) {
    scene.remove(extra);
    extra = undefined;
  } else {
    extra = new Mesh(cube.geometry, cube.material);
    extra.position.set(-2.5, 1, 0);
    scene.add(extra);
  }
  ui.text("scene-state", `${extra ? 3 : 2} meshes · shared immutable geometry`);
});

async function start(): Promise<void> {
  if (!navigator.gpu) {
    throw new Error("当前浏览器没有 WebGPU，请使用支持 WebGPU 的浏览器。");
  }
  const context = canvas.getContext("webgpu");
  if (!context) {
    throw new Error("无法创建 WebGPU canvas context。");
  }

  setPhase("创建最小 Renderer");
  renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: {
      enabled: false
    },
    renderScale: 1
  });
  await loader.initialize(renderer, { context });

  // Keep this example as a stable native baseline: no HZB, temporal
  // reconstruction, jitter, bloom, or post-process history.
  renderer.packed_visibility_hzb_enabled = false;
  renderer.packed_visibility_current_hzb_late_recheck_enabled = false;
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;

  resize();
  setPhase("烘焙 GeometryProduct");
  await loader.prepare(renderer, scene);
  ui.text("scene-state", `${metadata.instances} meshes · ${metadata.triangles} triangles`);
  setPhase("就绪 · 拖动旋转，滚轮缩放");
  running = true;
  disposeDevTools = await mountDemoDevTools(renderer);
  lastTime = performance.now();
  requestAnimationFrame(frame);
}

ui.onAction("reset-camera", resetCameraView);
window.addEventListener("resize", resize);
window.addEventListener(
  "pagehide",
  () => {
    loader.cancel();
    disposed = true;
    running = false;
    orbit.dispose();
    disposeDevTools();
    renderer?.destroy();
  },
  { once: true }
);

void start()
  .then(() => {
    observeRendererControls(ui, () => renderer);
    mountLibraryPanel({
      id: "hello-cube",
      panel: ui.panel,
      ui,
      renderer: () => renderer,
      scene: () => scene,
      camera,
      controls: () => orbit,
      canvas,
      framing: () => framingFromBounds([...scene.instances.bounding_box]),
      modules: [],
      physicalSky: false,
      nativeBaseline: true,
      resetCamera: resetCameraView,
      release: () => {
        loader.cancel();
        running = false;
        renderer?.destroy();
        ui.dispose();
      }
    });
  })
  .catch(fail);

window.addEventListener("pagehide", () => ui.dispose(), { once: true });
