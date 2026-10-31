import {
  InstanceSet,
  DirectionalLight,
  loadModel,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  type ModelAsset
} from "../../../engine/src/index.ts";
import { forestRegionTransforms } from "../../shared/forest.mjs";
import { exampleImageKernels } from "../../shared/image-kernels";

const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;
const input = document.querySelector<HTMLInputElement>("#model")!;
const status = document.querySelector<HTMLOutputElement>("#status")!;
const move = document.querySelector<HTMLButtonElement>("#move")!;
const regionButton = document.querySelector<HTMLButtonElement>("#region")!;
const scene = new Scene();
const sun = new DirectionalLight();
sun.intensity = 3.2;
sun.color.set(1, 0.96, 0.9, 1);
sun.casts_shadow = false;
sun.position.set(4, 7, -5);
sun.lookAt({ x: 0, y: 0, z: 0 });
scene.add(sun);
const camera = new PerspectiveCamera();
camera.far = 5000;
camera.position.set(800, 500, 900);
camera.lookAt({ x: 800, y: 0, z: 50 });
const controls = new OrbitControls(camera, canvas);
controls.target.set(800, 0, 50);
controls.reset();
let renderer: Renderer | undefined;
let model: ModelAsset | undefined;
const regions: InstanceSet[] = [];
const ids: Float64Array[] = [];
let loaded = true,
  disposed = false;
const abort = new AbortController();
const fail = (error: unknown) => {
  status.textContent = String(error);
  console.error(error);
  dispose();
};
function resize() {
  renderer?.resize(window.innerWidth, window.innerHeight);
}

input.onchange = () => {
  void start().catch(fail);
};
async function start() {
  const file = input.files?.[0];
  if (!file) return;
  input.disabled = true;
  status.textContent = "加载模型并准备 100,000 个 placement…";
  const kernels = await exampleImageKernels();
  if (disposed) return;
  renderer = new Renderer({
    imageTextureKernels: kernels,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false }
  });
  await renderer.initialize({ context: canvas.getContext("webgpu")! });
  if (disposed) {
    renderer.destroy();
    return;
  }
  resize();
  model = await loadModel(file, { cook: { source: { init: { signal: abort.signal } } } });
  if (disposed) {
    model.release();
    return;
  }
  for (let region = 0; region < 10; region++) {
    const set = new InstanceSet(model);
    ids.push(set.addMany(forestRegionTransforms(region)));
    regions.push(set);
    scene.add(set);
  }
  await renderer.prepare(scene);
  if (disposed) return;
  move.disabled = regionButton.disabled = false;
  status.textContent = "100,000 placements · 10 InstanceSets · 0 placement Nodes";
}
move.onclick = () => {
  const transforms = forestRegionTransforms(3, 100);
  for (let i = 0; i < 100; i++) transforms[i * 16 + 12] += 10;
  regions[3].setTransforms(ids[3].subarray(0, 100), transforms);
};
regionButton.onclick = () => {
  if (loaded) scene.remove(regions[4]);
  else scene.add(regions[4]);
  loaded = !loaded;
  status.textContent = `${loaded ? "100,000" : "90,000"} placements · 中间区域 ${loaded ? "已加载" : "已卸载"}`;
};
let last = performance.now();
function frame(time: number) {
  if (disposed) return;
  requestAnimationFrame(frame);
  if (!renderer || move.disabled) return;
  const dt = Math.min(0.1, (time - last) / 1000);
  last = time;
  controls.update(dt);
  try {
    renderer.render(scene, camera, dt);
  } catch (error) {
    fail(error);
  }
}
requestAnimationFrame(frame);
function dispose() {
  if (disposed) return;
  disposed = true;
  abort.abort();
  controls.dispose();
  renderer?.destroy();
  scene.dispose();
  for (const region of regions) region.dispose();
  model?.release();
}
window.addEventListener("resize", resize);
window.addEventListener("pagehide", dispose, { once: true });
