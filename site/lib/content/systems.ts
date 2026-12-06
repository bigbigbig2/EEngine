import type { Locale } from "@/lib/i18n/config";

type Text = readonly [string, string];
export const localText = (text: Text, locale: Locale) => text[locale === "en" ? 0 : 1];

export const systems = [
  {
    id: "gpu-scene",
    group: 0,
    title: ["GPU Scene & Publication", "GPU 场景与增量发布"],
    text: [
      "Compact render-world publication with shared 336B frame instances, not per-object CPU draw submission.",
      "紧凑的渲染世界增量发布与跨视图共享实例表，彻底告别逐对象 CPU Draw Call 提交。"
    ],
    schematic: "publication",
    source: "engine/src/gpu/ScenePublication.ts"
  },
  {
    id: "residency",
    group: 0,
    title: ["4-Bank Residency & VT BC7", "4-Bank 驻留与 MIT GPU BC7"],
    text: [
      "Atomic 4-bank virtual geometry pools and demand-driven virtual texturing backed by built-in MIT WebGPU BC7/BC5 compression.",
      "设备共享 4-Bank 几何驻留池与按需虚拟纹理，内置纯 MIT WebGPU 实时 BC7/BC5 压图省 75% 显存。"
    ],
    schematic: "pages",
    source: "engine/src/gpu/ImageTextureTranscoder.ts"
  },
  {
    id: "offline",
    group: 0,
    title: ["OpenUSD / glTF & Dual Cooker", "OpenUSD / glTF 与双端烘焙"],
    text: [
      "Native OpenUSD and glTF 2.0 loaders paired with offline C++ and browser multi-threaded WASM geometry/SDF cookers.",
      "原生加载 OpenUSD 与 glTF 2.0，配套离线 C++（MeshSDF BVH）与浏览器多线程 WASM 烘焙流送。"
    ],
    schematic: "product",
    source: "engine/tools/compile-asset-release.mjs"
  },
  {
    id: "virtual-geometry",
    group: 1,
    title: ["Virtual Geometry (1.62B)", "虚拟几何流送（1.62B）"],
    text: [
      "64-triangle meshlet DAGs with GPU screen-space error LOD selection for billion-triangle scenes.",
      "64 三角形层次化 Meshlet DAG 与全 GPU 屏幕误差 LOD 选择，验证 1.62B 源面流畅流送。"
    ],
    schematic: "hierarchy",
    source: "engine/src/gpu/VirtualGeometryResidency.ts"
  },
  {
    id: "visibility",
    group: 1,
    title: ["GPU Wave Cull & 2-Pass HZB", "GPU 波次剔除与双遍 HZB"],
    text: [
      "Seedless wave traversal, normal-cone backface culling, 2048B LDS micro-triangle culling, and 2-pass HZB recheck.",
      "无种子波次遍历、保守法线锥背面剔除、LDS 微三角剔除与双遍 HZB 保守深度复检。"
    ],
    schematic: "cull",
    source: "engine/src/render/ViewGeometryExecution.ts"
  },
  {
    id: "visibility-buffer",
    group: 1,
    title: ["Packed Visibility Buffer", "紧凑可见性缓冲（8B/px）"],
    text: [
      "Replaces bulky 48 B/px G-Buffers with compact 8 B/px visibility keys and Reverse-Z FP32 depth.",
      "以每像素 8B 可见性键与 Reverse-Z 深度取代 48B 巨型 G-Buffer，带宽直降 6 倍。"
    ],
    schematic: "visibility",
    source: "engine/src/render/passes/PackedVisibilityPass.ts"
  },
  {
    id: "native-material",
    group: 2,
    title: ["Material Graph → Native WGSL", "材质图直译原生 WGSL"],
    text: [
      "Appearance Graph compiles through typed IR and compile-time DCE directly into specialized ExecutionBin WGSL—zero VM fallback.",
      "材质节点图经类型化 IR 与编译期死代码裁剪直译专用 WGSL，按拓扑分桶执行，零虚拟机开销。"
    ],
    schematic: "material",
    source: "engine/src/material/AppearanceGraphCompiler.ts"
  },
  {
    id: "vsm",
    group: 2,
    title: ["VSM, Local VSM & LTC Lights", "VSM 阴影与 LTC 矩形面光"],
    text: [
      "Static/dynamic split Virtual Shadow Maps, multi-light Local VSM, and linearly transformed cosine RectAreaLights.",
      "静动分离虚拟阴影图、多路灯 Local VSM 软阴影，完整覆盖太阳/点/聚光与 LTC 矩形面光源。"
    ],
    schematic: "pages",
    source: "engine/src/render/vsm"
  },
  {
    id: "ao",
    group: 2,
    title: ["XeGTAO Directional AO", "XeGTAO 方向性环境遮蔽"],
    text: [
      "Edge-preserving directional screen-space ambient occlusion that shrinks cleanly to near-field contact AO with GI enabled.",
      "保边全分辨率方向性遮蔽，开启动态 GI 时自动收缩为近场接触遮蔽，杜绝暗部双重发黑。"
    ],
    schematic: "rays",
    source: "engine/src/render/ao"
  },
  {
    id: "gi",
    group: 2,
    title: ["Modular Lumen Dynamic GI", "Modular Lumen 动态全局光"],
    text: [
      "Two-level sparse World SDF, world surface radiance cache, and screen probes delivering real-time multi-bounce GI without hardware RT.",
      "两级稀疏 World SDF、世界表面辐亮度缓存与屏幕探针，免硬件光追与烘焙实现实时多弹动态 GI。"
    ],
    schematic: "cache",
    source: "engine/src/render/gi/GiRenderer.ts"
  },
  {
    id: "sssr",
    group: 2,
    title: ["FidelityFX SSSR & Offscreen", "FidelityFX SSSR 双层反射"],
    text: [
      "Stochastic screen-space reflections with separate Base/Clearcoat histories, empty-work gating, and surface-cache offscreen fallback.",
      "Base/Clearcoat 双独立历史降噪、空工作零开销跳过，以及屏幕未命中时的表面缓存离屏反射补全。"
    ],
    schematic: "rays",
    source: "engine/src/render/reflections"
  },
  {
    id: "environment",
    group: 2,
    title: ["Weather, Foliage & Film Post", "物理气象、植被与电影后处理"],
    text: [
      "Hillaire sky, 3D Froxel fog, volumetric clouds, rain/snow/lightning, GPU grass & impostors, DoF/Motion Blur, AgX LUT, and TAA/FSR3.",
      "Hillaire 天空、Froxel 雾、体积云、雨雪雷电、GPU 草海与八面体森林，衔接景深/动模、AgX LUT 与 TAA/FSR3。"
    ],
    schematic: "atmosphere",
    source: "engine/src/render/environment"
  }
] as const;

export const firstSceneCode = `import {
  Scene, PerspectiveCamera, Renderer,
  DirectionalLight, loadAssetRelease
} from "eengine";
import { mountDevToolsPanel } from "eengine/devtools-ui";

const renderer = new Renderer();
await renderer.initialize({
  context: canvas.getContext("webgpu")!,
  shadows: { mode: "vsm", localVsm: true },
  globalIllumination: { enabled: true, profile: "quality" },
  ambientOcclusion: { mode: "xegtao", quality: "directional" },
  reflections: { mode: "sssr" },
  upscaling: { mode: "auto" } // 1.0x Inline TAA / <1.0x FSR3
});

const scene = new Scene();
const camera = new PerspectiveCamera({ fov: 50, near: 0.1 });
scene.add(new DirectionalLight({ intensity: 4.5 }));

const release = await loadAssetRelease("/assets/sponza/release.json");
scene.add(release.instantiate());

mountDevToolsPanel(renderer.getDevToolsPort(), { theme: "dark", hotkey: "F9" });
await renderer.prepare(scene);
renderer.render(scene, camera);`;
