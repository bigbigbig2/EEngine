/**
 * 统一的渲染调试视图选择。
 *
 * `none` 是完全关闭状态；只有 status 为 `supported` 的非 none 视图才会
 * 向主 FrameGraph 添加 Pass 和瞬态输出。其余条目先登记缺失的数据契约，
 * 避免用占位颜色冒充已经具备可观测能力。
 */
export const RenderDebugView = {
  None: "none",
  VisibilityKey: "visibility-key",
  MeshletId: "meshlet-id",
  Depth: "depth",
  HzbMip: "hzb-mip",
  RejectedFrustum: "rejected-frustum",
  RejectedCone: "rejected-cone",
  RejectedHzb: "rejected-hzb",
  LodClusterLevel: "lod-cluster-level",
  RasterClassification: "raster-classification",
  MaterialId: "material-id",
  BaseColor: "base-color",
  VirtualTextureWantedMip: "vt-wanted-mip",
  VirtualTextureActualMip: "vt-actual-mip",
  VirtualTextureFallback: "vt-fallback",
  VirtualTextureFallbackOverlay: "vt-fallback-overlay",
  VirtualTexturePages: "vt-pages",
  VirtualTexturePageOverlay: "vt-page-overlay",
  ShadingNormal: "shading-normal",
  Roughness: "roughness",
  Metallic: "metallic",
  Occlusion: "occlusion",
  AmbientOcclusion: "ambient-occlusion",
  AmbientOcclusionTemporal: "ambient-occlusion-temporal",
  AoRaw: "ao-raw",
  AoSpatial: "ao-spatial",
  AoTemporal: "ao-temporal",
  AoEdges: "ao-edges",
  AoNormal: "ao-normal",
  AoViewDepth: "ao-view-depth",
  AoDepthMip1: "ao-depth-mip1",
  AoDepthMip2: "ao-depth-mip2",
  AoDepthMip3: "ao-depth-mip3",
  AoDepthMip4: "ao-depth-mip4",
  ScreenSpaceReflectionHitMiss: "screen-space-reflection-hit-miss",
  ScreenSpaceReflectionResolve: "screen-space-reflection-resolve",
  ScreenSpaceReflectionTemporal: "screen-space-reflection-temporal",
  ScreenSpaceReflectionHistoryConfidence: "screen-space-reflection-history-confidence",
  ScreenSpaceReflectionSamples: "screen-space-reflection-samples",
  ScreenSpaceReflectionVariance: "screen-space-reflection-variance",
  ScreenSpaceReflectionNormal: "screen-space-reflection-normal",
  ScreenSpaceReflectionRoughness: "screen-space-reflection-roughness",
  ScreenSpaceReflectionSampling: "screen-space-reflection-sampling",
  ScreenSpaceReflectionReprojectionReason: "screen-space-reflection-reprojection-reason",
  ScreenSpaceReflectionRaw: "screen-space-reflection-raw",
  ScreenSpaceReflectionReprojected: "screen-space-reflection-reprojected",
  ScreenSpaceReflectionEndpoint: "screen-space-reflection-endpoint",
  Emissive: "emissive",
  Velocity: "velocity",
  HistoryValidity: "history-validity",
  Reactive: "reactive",
  IndirectDiffuse: "indirect-diffuse",
  IndirectSpecular: "indirect-specular",
  LinearHdr: "linear-hdr"
} as const;

export type RenderDebugView = (typeof RenderDebugView)[keyof typeof RenderDebugView];

export type RenderDebugViewStatus = {
  view: RenderDebugView;
  label: string;
  status: "disabled" | "supported" | "unsupported";
  reason: string;
};

export const RENDER_DEBUG_VIEW_OPTIONS: readonly RenderDebugViewStatus[] = [
  ...[
    [RenderDebugView.VirtualTextureWantedMip, "VT · Requested mip"],
    [RenderDebugView.VirtualTextureActualMip, "VT · Sampled mip"],
    [RenderDebugView.VirtualTextureFallback, "VT · Fallback levels"],
    [RenderDebugView.VirtualTextureFallbackOverlay, "VT · Material + fallback"],
    [RenderDebugView.VirtualTexturePages, "VT · Virtual pages"],
    [RenderDebugView.VirtualTexturePageOverlay, "VT · Material + page borders"]
  ].map(([view, label]) => descriptor(view as RenderDebugView, label!, "supported", "Opaque native sample diagnostics for the selected VT source; actual participating trilinear lookups, before temporal reconstruction")),
  descriptor(RenderDebugView.None, "关闭", "disabled", "不添加调试 Pass 或资源"),
  descriptor(
    RenderDebugView.VisibilityKey,
    "Visibility Key",
    "supported",
    "回查 RasterWork/Cluster/Meshlet/Instance/Material 的统一 VisibilityKey"
  ),
  descriptor(RenderDebugView.MeshletId, "Meshlet ID", "supported", "按当前可见 Meshlet 的几何与局部 ID 分色"),
  descriptor(
    RenderDebugView.Depth,
    "反向 Z Depth",
    "supported",
    "显示 depth32float mip 0；近处为亮色，背景为黑色"
  ),
  descriptor(RenderDebugView.HzbMip, "HZB mip", "unsupported", "HZB 尚未提供稳定的 mip 选择与显示输入契约"),
  descriptor(
    RenderDebugView.RejectedFrustum,
    "Frustum reject",
    "unsupported",
    "当前只统计拒绝数量，没有逐实例或逐 Cluster 原因缓冲"
  ),
  descriptor(
    RenderDebugView.RejectedCone,
    "Cone reject",
    "unsupported",
    "当前没有可靠且互斥的 cone reject producer"
  ),
  descriptor(
    RenderDebugView.RejectedHzb,
    "HZB reject",
    "unsupported",
    "当前没有逐实例或逐 Cluster 的 HZB reject 原因缓冲"
  ),
  descriptor(
    RenderDebugView.LodClusterLevel,
    "LOD / Cluster level",
    "unsupported",
    "当前主链没有层次 LOD level 输出"
  ),
  descriptor(
    RenderDebugView.RasterClassification,
    "SW / HW classification",
    "unsupported",
    "当前只有硬件光栅，尚无统一分类输出"
  ),
  descriptor(
    RenderDebugView.MaterialId,
    "Material ID",
    "supported",
    "显示 Surface ABI v1 metadata 低 16 位 resident MaterialRecord slot"
  ),
  descriptor(
    RenderDebugView.BaseColor,
    "Base color",
    "supported",
    "Opaque native base color, without lighting or exposure"
  ),
  descriptor(
    RenderDebugView.ShadingNormal,
    "Shading normal",
    "supported",
    "Opaque native world shading normal after the actual normal map"
  ),
  descriptor(
    RenderDebugView.Roughness,
    "Roughness",
    "supported",
    "Opaque native perceptual roughness from the material graph"
  ),
  descriptor(
    RenderDebugView.Metallic,
    "Metallic",
    "unsupported",
    "当前 fused native path 未产生此独立产品；Stage 5 接入真实 debug-only producer 后开放"
  ),
  descriptor(
    RenderDebugView.Occlusion,
    "Occlusion",
    "unsupported",
    "当前 fused native path 未产生此独立产品；Stage 5 接入真实 debug-only producer 后开放"
  ),
  descriptor(
    RenderDebugView.AmbientOcclusion,
    "AO · Full-Rate Resolve",
    "supported",
    "全率表面感知Resolve后的实际生产AO，白色表示无遮挡/关闭"
  ),
  descriptor(
    RenderDebugView.AmbientOcclusionTemporal,
    "AO · 颜色时域重建",
    "supported",
    "生产AO灰度作为FSR3输入；此视图展示颜色重建输出，独立AO历史见AO · Temporal"
  ),
  descriptor(
    RenderDebugView.AoSpatial,
    "AO · Spatial",
    "supported",
    "真实低率几何过滤结果，Scalar为线性可见度"
  ),
  descriptor(
    RenderDebugView.AoTemporal,
    "AO · Temporal",
    "supported",
    "真实低率AO history积累结果，Scalar为线性可见度；不经过FSR3"
  ),
  descriptor(
    RenderDebugView.AoRaw,
    "AO raw",
    "supported",
    "Main真实输出，Scalar为R16F线性可见度，Directional包含源曲线"
  ),
  descriptor(
    RenderDebugView.AoEdges,
    "AO edges",
    "supported",
    "边缘连通性：R=左，G=右，B=上，下方向白色混合；需开启 AO"
  ),
  descriptor(
    RenderDebugView.AoNormal,
    "AO view normal",
    "supported",
    "实际深度重建的 XeGTAO 视空间法线 ×0.5+0.5；需开启 AO"
  ),
  ...[
    RenderDebugView.AoViewDepth,
    RenderDebugView.AoDepthMip1,
    RenderDebugView.AoDepthMip2,
    RenderDebugView.AoDepthMip3,
    RenderDebugView.AoDepthMip4
  ].map((view, mip) =>
    descriptor(
      view,
      `AO view depth mip ${mip}`,
      "supported",
      "线性世界单位深度：z/(1+z)，忽略 padding；需开启 AO"
    )
  ),
  descriptor(
    RenderDebugView.Emissive,
    "Emissive",
    "unsupported",
    "当前 fused native path 未产生此独立产品；Stage 5 接入真实 debug-only producer 后开放"
  ),
  descriptor(
    RenderDebugView.ScreenSpaceReflectionHitMiss,
    "SSR hit / miss",
    "supported",
    "SSSR selected base/coat trace hit confidence; inactive when disabled"
  ),
  descriptor(
    RenderDebugView.ScreenSpaceReflectionResolve,
    "SSR resolve",
    "supported",
    "SSSR selected base/coat prefilter radiance"
  ),
  descriptor(
    RenderDebugView.ScreenSpaceReflectionTemporal,
    "SSR temporal",
    "supported",
    "SSSR selected base/coat final temporal radiance"
  ),
  descriptor(
    RenderDebugView.ScreenSpaceReflectionHistoryConfidence,
    "SSR history confidence",
    "supported",
    "SSSR selected base/coat reprojection acceptance"
  ),
  descriptor(RenderDebugView.Velocity, "Velocity", "supported", "方向映射为色相，屏幕空间速度映射为亮度"),
  descriptor(RenderDebugView.ScreenSpaceReflectionSamples, "SSR sample count", "supported",
    "Selected lobe actual accumulated samples: black=0, red=1, green≈16, cyan≈32"),
  descriptor(RenderDebugView.ScreenSpaceReflectionVariance, "SSR variance", "supported",
    "Selected lobe final normalized variance, displayed as sqrt(clamp(v,0,1))"),
  descriptor(RenderDebugView.ScreenSpaceReflectionNormal, "SSR receiver normal", "supported",
    "Actual packed base/coat world shading normal, decoded and normalized"),
  descriptor(RenderDebugView.ScreenSpaceReflectionRoughness, "SSR receiver roughness", "supported",
    "Actual packed alpha decoded to perceptual roughness sqrt(alpha)"),
  descriptor(RenderDebugView.ScreenSpaceReflectionSampling, "SSR ray classification", "supported",
    "Selected lobe: blue=base ray, orange=variance ray, pink=boundary ray, green=quad copy, white=mirror ray"),
  descriptor(RenderDebugView.ScreenSpaceReflectionReprojectionReason, "SSR reprojection reason", "supported",
    "Red=global reset, orange=invalid motion, pink=hard identity, yellow=surface radiance discard, blue=geometry rejection, green=surface accepted, cyan=virtual accepted"),
  descriptor(RenderDebugView.ScreenSpaceReflectionRaw, "SSR raw radiance", "supported",
    "Actual selected lobe trace radiance captured before denoising, qualified by current receiver/depth"),
  descriptor(RenderDebugView.ScreenSpaceReflectionReprojected, "SSR reprojected radiance", "supported",
    "Actual selected lobe history candidate captured before scratch reuse, qualified by current receiver/depth"),
  descriptor(RenderDebugView.ScreenSpaceReflectionEndpoint, "SSR endpoint length", "supported",
    "Black=no trace, magenta=invalid endpoint, orange=valid zero, green=log2(1+world length)/8"),
  descriptor(
    RenderDebugView.HistoryValidity,
    "History validity",
    "supported",
    "Native TemporalFacts：绿色 motion-valid，红色 invalid motion，蓝色 hard replacement"
  ),
  descriptor(RenderDebugView.Reactive, "Reactive", "supported", "显示软 reactive；不包含局部 hard rejection"),
  descriptor(
    RenderDebugView.IndirectDiffuse,
    "Diffuse IBL",
    "unsupported",
    "当前 fused native path 未产生此独立产品；Stage 5 接入真实 debug-only producer 后开放"
  ),
  descriptor(
    RenderDebugView.IndirectSpecular,
    "Specular IBL",
    "unsupported",
    "当前 fused native path 未产生此独立产品；Stage 5 接入真实 debug-only producer 后开放"
  ),
  descriptor(
    RenderDebugView.LinearHdr,
    "Linear HDR",
    "supported",
    "显示 tonemap/exposure 前 working-linear scene color"
  )
] as const;

const STATUS_BY_VIEW = new Map(RENDER_DEBUG_VIEW_OPTIONS.map((entry) => [entry.view, entry]));

export function getRenderDebugViewStatus(view: RenderDebugView): RenderDebugViewStatus {
  const status = STATUS_BY_VIEW.get(view);
  if (status === undefined) {
    throw new Error(`Unknown render debug view '${String(view)}'`);
  }
  return { ...status };
}

export function isRenderableRenderDebugView(view: RenderDebugView): boolean {
  return getRenderDebugViewStatus(view).status === "supported";
}

function descriptor(
  view: RenderDebugView,
  label: string,
  status: RenderDebugViewStatus["status"],
  reason: string
): RenderDebugViewStatus {
  return { view, label, status, reason };
}
