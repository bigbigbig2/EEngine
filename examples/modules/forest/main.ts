import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { allowPanelFrame } from "../../shared/panel-frame-control.ts";
import { mountLibraryPanel } from "../../shared/panel-runtime.ts";
import { observeRendererControls } from "../../shared/renderer-control-observation.ts";
import { PANEL } from "./panel.ts";
import { ExampleControls } from "../../shared/example-controls.ts";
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

const loader = new ExampleLoadingScreen({
  name: document.title,
  mode: "selection",
  scene: () => scene,
  chooseFile: () => ui.chooseFile("model")
});
const ui = new ExampleControls(PANEL);
document.getElementById("phase")!.textContent = "选择 GLB 模型，创建 100,000 个实例";

const canvas = document.querySelector<HTMLCanvasElement>("#viewport")!;

ui.output("status");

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
  loader.fail(error);
  ui.text("status", String(error));
  console.error(error);
  dispose();
};
function resize() {
  renderer?.resize(window.innerWidth, window.innerHeight);
}

ui.onChange("model", () => {
  void start()
    .then(() => {
      observeRendererControls(ui, () => renderer);
      mountLibraryPanel({
        id: "forest",
        panel: ui.panel,
        ui,
        renderer: () => renderer,
        scene: () => scene,
        camera,
        controls: () => controls,
        canvas,

        modules: [],
        physicalSky: false,
        nativeBaseline: false,
        resetCamera: () => {
          camera.position.set(800, 500, 900);
          controls.target.set(800, 0, 50);
          camera.lookAt(controls.target);
          controls.reset();
        },
        release: dispose
      });
    })
    .catch(fail);
});
async function start() {
  const file = ui.files("model")?.[0];
  if (!file) return;
  ui.disable("model", true);
  ui.text("status", "加载模型并准备 100,000 个 placement…");
  const kernels = await loader.task("environment", "读取并校验本地图像处理内核", () => exampleImageKernels());
  if (disposed) return;
  renderer = new Renderer({
    imageTextureKernels: kernels,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false }
  });
  await loader.initialize(renderer, { context: canvas.getContext("webgpu")! });
  if (disposed) {
    renderer.destroy();
    return;
  }
  resize();
  model = await loader.task("assets", "读取并解析所选 GLB 模型", () =>
    loadModel(file, { cook: { source: { init: { signal: abort.signal } } } })
  );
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
  await loader.prepare(renderer, scene);
  if (disposed) return;
  ui.disable("move", ui.disable("region", false));
  ui.text("status", "100,000 placements · 10 InstanceSets · 0 placement Nodes");
}
ui.onAction("move", () => {
  const transforms = forestRegionTransforms(3, 100);
  for (let i = 0; i < 100; i++) transforms[i * 16 + 12] += 10;
  regions[3].setTransforms(ids[3].subarray(0, 100), transforms);
});
ui.onAction("region", () => {
  if (loaded) scene.remove(regions[4]);
  else scene.add(regions[4]);
  loaded = !loaded;
  ui.text("status", `${loaded ? "100,000" : "90,000"} placements · 中间区域 ${loaded ? "已加载" : "已卸载"}`);
});
let last = performance.now();
function frame(time: number) {
  if (disposed) return;
  requestAnimationFrame(frame);
  if (!renderer || ui.isDisabled("move")) return;
  const dt = Math.min(0.1, (time - last) / 1000);
  last = time;
  controls.update(dt);
  try {
    if (allowPanelFrame(renderer)) renderer.render(scene, camera, dt);
  } catch (error) {
    fail(error);
  }
}
requestAnimationFrame(frame);
function dispose() {
  loader.cancel();
  if (disposed) return;
  disposed = true;
  ui.dispose();
  abort.abort();
  controls.dispose();
  renderer?.destroy();
  scene.dispose();
  for (const region of regions) region.dispose();
  model?.release();
}
window.addEventListener("resize", resize);
window.addEventListener("pagehide", dispose, { once: true });

window.addEventListener("pagehide", () => ui.dispose(), { once: true });
