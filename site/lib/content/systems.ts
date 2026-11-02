import type { Locale } from "@/lib/i18n/config";

type Text = readonly [string, string];
export const localText = (text: Text, locale: Locale) => text[locale === "en" ? 0 : 1];
export const systems = [
  {
    id: "gpu-scene",
    group: 0,
    title: ["GPU Scene", "GPU 场景"],
    text: [
      "Compact render-world publication for GPU-owned execution, not per-object draw submission.",
      "紧凑的渲染世界发布，围绕 GPU 执行组织，而非逐对象提交 Draw Call。"
    ],
    schematic: "publication",
    source: "engine/src/gpu/ScenePublication.ts"
  },
  {
    id: "residency",
    group: 0,
    title: ["Residency & Streaming", "驻留与流送"],
    text: [
      "Geometry and image products move through explicit residency, publication and bounded streaming.",
      "几何与图片产品通过显式驻留、发布与有界流送路径进入 GPU。"
    ],
    schematic: "pages",
    source: "engine/src/gpu/VirtualGeometryResidency.ts"
  },
  {
    id: "offline",
    group: 0,
    title: ["Offline Asset Products", "离线资产产品"],
    text: [
      "Cook content into runtime-oriented products. Source GLB is an input, not the final GPU format.",
      "将内容编译为面向运行时的产品。源 GLB 是输入，而非 GPU 最终格式。"
    ],
    schematic: "product",
    source: "engine/tools/compile-asset-release.mjs"
  },
  {
    id: "virtual-geometry",
    group: 1,
    title: ["Virtual Geometry", "虚拟几何"],
    text: [
      "Hierarchical geometry, meshlets, GPU LOD and screen-space error selection for dense scenes.",
      "层次化几何、Meshlet、GPU LOD 与屏幕空间误差选择，共同支撑高密度场景。"
    ],
    schematic: "hierarchy",
    source: "engine/src/gpu/VirtualGeometryResidency.ts"
  },
  {
    id: "visibility",
    group: 1,
    title: ["GPU Culling & Work", "GPU 裁剪与工作生成"],
    text: [
      "Frustum, cone and HZB-driven visibility feed GPU-generated meshlet work.",
      "视锥、锥体与 HZB 驱动的可见性，为 GPU Meshlet 工作生成提供输入。"
    ],
    schematic: "cull",
    source: "engine/src/render/features/VisibilityFeature.ts"
  },
  {
    id: "visibility-buffer",
    group: 1,
    title: ["Visibility Buffer", "可见性缓冲"],
    text: [
      "Separate geometry visibility from material evaluation without a universal G-buffer.",
      "将几何可见性与材质求值解耦，不构造通用的 G-buffer。"
    ],
    schematic: "visibility",
    source: "engine/src/render/features/VisibilityFeature.ts"
  },
  {
    id: "native-material",
    group: 2,
    title: ["Native Material", "原生材质"],
    text: [
      "Appearance Graph compiles into native GPU code, not a compatibility renderer or VM.",
      "外观图编译为原生 GPU 代码，不依赖兼容渲染器或解释型 VM。"
    ],
    schematic: "material",
    source: "engine/src/material/AppearanceGraphCompiler.ts"
  },
  {
    id: "vsm",
    group: 2,
    title: ["Virtual Shadow Maps", "虚拟阴影贴图"],
    text: [
      "Explicit directional-shadow demand, allocation, geometry work and sampling.",
      "显式组织方向光阴影需求、分配、几何工作与采样。"
    ],
    schematic: "pages",
    source: "engine/src/render/vsm"
  },
  {
    id: "ao",
    group: 2,
    title: ["XeGTAO", "XeGTAO 环境光遮蔽"],
    text: [
      "Directional screen-space ambient occlusion integrated into the native surface path.",
      "方向性屏幕空间环境光遮蔽，接入原生表面主链。"
    ],
    schematic: "rays",
    source: "engine/src/render/ao"
  },
  {
    id: "scgi",
    group: 2,
    title: ["Surface Cache GI", "表面缓存 GI"],
    text: [
      "World-space directional diffuse research with bounded screen-space residual gathering.",
      "基于世界空间方向性漫反射缓存及有界屏幕空间残差收集的研究路径。"
    ],
    experimental: true,
    schematic: "cache",
    source: "engine/src/render/gi/ScgiRenderer.ts"
  },
  {
    id: "sssr",
    group: 2,
    title: ["Stochastic Reflections", "随机屏幕空间反射"],
    text: [
      "Screen-space reflections with temporal integration and explicit reflection products.",
      "采用时域整合和显式反射产品的屏幕空间反射路径。"
    ],
    schematic: "rays",
    source: "engine/src/render/reflections"
  },
  {
    id: "environment",
    group: 2,
    title: ["Physical Environment", "物理环境"],
    text: [
      "Physical sky and aerial perspective as frame products, not a background-only effect.",
      "物理天空和空气透视作为帧产品参与合成，而非仅作为背景。"
    ],
    schematic: "atmosphere",
    source: "engine/src/render/environment"
  }
] as const;

export const firstSceneCode = `import { Scene, PerspectiveCamera, Renderer, loadModel } from "eengine";

const renderer = new Renderer();
await renderer.initialize({ context: canvas.getContext("webgpu")! });

const scene = new Scene();
const camera = new PerspectiveCamera();
camera.position.z = 5;

const model = await loadModel("/scene.glb");
scene.add(model.instantiate());

await renderer.prepare(scene);
renderer.render(scene, camera); // Call each animation frame.`;
