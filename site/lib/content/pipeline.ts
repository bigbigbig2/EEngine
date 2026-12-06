import type { Locale } from "@/lib/i18n/config";

export type Lane = "content" | "geometry" | "surface" | "temporal";
export type PipelineNode = {
  id: string;
  lane: Lane;
  label: [string, string];
  description: [string, string];
  source: string;
  branch?: boolean;
};
export type PipelineEdge = { from: string; to: string; kind: "main" | "dependency" | "resource" };

// A presentation map of actual owners/products, not a second executable feature registry.
const node = (
  id: string,
  lane: Lane,
  label: [string, string],
  description: [string, string],
  source: string,
  branch = false
): PipelineNode => ({ id, lane, label, description, source, branch });
const program = "engine/src/render/program/FrameProgram.ts";
export const pipelineNodes: PipelineNode[] = [
  node(
    "scene",
    "content",
    ["Scene / Model / InstanceSet", "场景 / 模型 / 实例集"],
    ["Application-owned scene and reusable CPU content.", "应用拥有场景及可复用的 CPU 内容。"],
    "engine/src/scene/Scene.ts"
  ),
  node(
    "import",
    "content",
    ["Content Import", "内容导入"],
    ["Source admission and semantic interpretation.", "源内容接纳与语义解释。"],
    "engine/src/loaders/loadModel.ts"
  ),
  node(
    "cook",
    "content",
    ["Offline Cook / Product", "离线编译 / 产品"],
    ["Compile geometry, query, image, material and instances.", "编译几何、查询、图片、材质与实例产品。"],
    "engine/tools/compile-asset-release.mjs"
  ),
  node(
    "release",
    "content",
    ["Asset Release / Range", "资产发布 / Range 访问"],
    ["Authenticated immutable dependencies and range access.", "可验证的不可变依赖与按范围读取。"],
    "engine/src/assets/AssetRelease.ts"
  ),
  node(
    "publication",
    "content",
    ["GPU Scene Publication", "GPU 场景发布"],
    ["Explicit membership, content and retirement boundaries.", "显式成员关系、内容发布与退休边界。"],
    "engine/src/gpu/ScenePublication.ts"
  ),
  node(
    "residency",
    "content",
    ["Geometry + Image Residency", "几何与图片驻留"],
    ["Bounded device ownership; source bytes are not VRAM.", "有界设备资源所有权；源字节数不等于显存。"],
    "engine/src/gpu/GpuModelResidency.ts"
  ),
  node(
    "geometry",
    "geometry",
    ["Virtual Geometry", "虚拟几何"],
    ["Paged hierarchical geometry products.", "分页层次化几何产品。"],
    "engine/src/gpu/VirtualGeometryResidency.ts"
  ),
  node(
    "hierarchy",
    "geometry",
    ["Hierarchy / LOD / SSE", "层次遍历 / LOD / SSE"],
    ["Select meshlet work against screen-space error.", "依据屏幕空间误差选择 Meshlet 工作。"],
    "engine/src/render/features/VisibilityFeature.ts"
  ),
  node(
    "cull",
    "geometry",
    ["Frustum / Cone / HZB", "视锥 / 锥体 / HZB"],
    ["Conservative visibility with temporal depth input.", "利用时域深度输入进行保守可见性判断。"],
    "engine/src/render/features/VisibilityFeature.ts"
  ),
  node(
    "work",
    "geometry",
    ["GPU Meshlet Work", "GPU Meshlet 工作"],
    ["GPU-driven geometry work generation.", "GPU 驱动的几何工作生成。"],
    "engine/src/render/features/VisibilityFeature.ts"
  ),
  node(
    "visibility",
    "geometry",
    ["Packed Visibility + Depth", "紧凑可见性与深度"],
    ["Visibility identities feed native material reconstruction.", "可见性身份为原生材质重建提供输入。"],
    program
  ),
  node(
    "hzb",
    "geometry",
    ["HZB", "层次深度缓冲"],
    ["Hierarchical depth with feedback into visibility.", "层次化深度反馈到可见性路径。"],
    program
  ),
  node(
    "vsm",
    "surface",
    ["VSM", "虚拟阴影"],
    ["Demand, allocation, raster and sampling products.", "阴影需求、分配、光栅与采样产品。"],
    "engine/src/render/vsm",
    true
  ),
  node(
    "ao",
    "surface",
    ["XeGTAO", "环境光遮蔽"],
    ["Directional indirect visibility from view depth.", "根据视图深度生成方向性间接可见性。"],
    "engine/src/render/ao",
    true
  ),
  node(
    "lights",
    "surface",
    ["Local Light Work", "局部光源工作"],
    ["Bounded light work consumed by final lighting.", "为最终光照提供有界局部光源工作。"],
    "engine/src/render/lighting/LocalLightWorkGenerator.ts",
    true
  ),
  node(
    "scgi",
    "surface",
    ["Modular Lumen GI", "Modular Lumen 动态 GI"],
    [
      "Two-level sparse World SDF, surface radiance cache, and screen probes.",
      "两级稀疏 World SDF、世界表面辐亮度缓存与屏幕探针动态全局光。"
    ],
    "engine/src/render/gi/GiRenderer.ts",
    true
  ),
  node(
    "sssr",
    "surface",
    ["SSSR", "随机屏幕空间反射"],
    ["Temporal screen-space indirect specular products.", "时域屏幕空间间接镜面反射产品。"],
    "engine/src/render/reflections",
    true
  ),
  node(
    "surface",
    "surface",
    ["Native Surface / Material", "原生表面 / 材质"],
    ["Visibility reconstruction and native compiled material evaluation.", "可见性重建与原生编译材质求值。"],
    "engine/src/render/surface/NativeSurface.ts"
  ),
  node(
    "lighting",
    "surface",
    ["Direct + Indirect Radiance", "直接与间接辐射度"],
    ["Explicit lighting inputs meet final-pixel surface evaluation.", "显式光照输入进入最终像素表面求值。"],
    program
  ),
  node(
    "sky",
    "surface",
    ["Physical Sky / Background", "物理天空 / 背景"],
    ["Physical or authored environment composition.", "物理或预制环境合成。"],
    program
  ),
  node(
    "aerial",
    "surface",
    ["Aerial Perspective", "空气透视"],
    ["Atmospheric perspective applied to scene radiance.", "对场景辐射度应用大气透视。"],
    program
  ),
  node(
    "classification",
    "temporal",
    ["Temporal Classification", "时域分类"],
    ["Identity and response products qualify reconstruction.", "身份与响应产品限定时域重建。"],
    program
  ),
  node(
    "fsr3",
    "temporal",
    ["FSR3 / Native AA", "FSR3 / 原生抗锯齿"],
    ["Temporal reconstruction at explicit output resolution.", "在显式输出分辨率下执行时域重建。"],
    program
  ),
  node(
    "exposure",
    "temporal",
    ["Radiometry / Exposure", "辐射度 / 曝光"],
    ["Exposure and radiometric adaptation.", "曝光与辐射度适应。"],
    program
  ),
  node(
    "bloom",
    "temporal",
    ["Bloom", "泛光"],
    ["HDR bloom contributes before display presentation.", "HDR 泛光在最终显示之前合成。"],
    program
  ),
  node(
    "present",
    "temporal",
    ["Present", "呈现"],
    ["Final display color into the canvas target.", "最终显示颜色输出到画布。"],
    program
  )
];
const chain = (ids: string[]): PipelineEdge[] =>
  ids.slice(1).map((to, index) => ({ from: ids[index]!, to, kind: "main" }));
export const pipelineEdges: PipelineEdge[] = [
  ...chain(["scene", "import", "cook", "release", "publication", "residency"]),
  ...chain(["geometry", "hierarchy", "cull", "work", "visibility", "hzb"]),
  ...chain(["surface", "lighting", "sky", "aerial"]),
  ...chain(["classification", "fsr3", "exposure", "bloom", "present"]),
  { from: "residency", to: "geometry", kind: "resource" },
  { from: "hzb", to: "cull", kind: "resource" },
  ...["vsm", "ao", "lights", "scgi", "sssr", "surface"].map((to) => ({
    from: "visibility",
    to,
    kind: "dependency" as const
  })),
  ...["vsm", "ao", "lights", "scgi", "sssr"].map((from) => ({
    from,
    to: "lighting",
    kind: "dependency" as const
  })),
  { from: "residency", to: "surface", kind: "resource" },
  { from: "aerial", to: "classification", kind: "main" }
];
export const pipelineLabel = (node: PipelineNode, locale: Locale) => node.label[locale === "en" ? 0 : 1];
