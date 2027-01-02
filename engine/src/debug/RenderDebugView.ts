/**
 * 统一的渲染调试视图选择。
 *
 * `none` 是完全关闭状态；只有 status 为 `supported` 的非 none 视图才会
 * 向主 FrameGraph 添加按需 Pass 或延迟编译调试着色器变体，关闭时严格 0 开销。
 * 尚未具备真实生产者的视图诚实标注为 `unsupported`，绝不用占位颜色冒充。
 */
export const RenderDebugView = {
  None: "none",
  // ── 几何与可见性 (M1 / M2) ──
  VisibilityKey: "visibility-key",
  MeshletId: "meshlet-id",
  Depth: "depth",
  HzbMip: "hzb-mip",
  RejectedFrustum: "rejected-frustum",
  RejectedCone: "rejected-cone",
  RejectedHzb: "rejected-hzb",
  LodClusterLevel: "lod-cluster-level",
  RasterClassification: "raster-classification",
  // ── 材质与虚拟纹理 (M2) ──
  MaterialId: "material-id",
  BaseColor: "base-color",
  ShadingNormal: "shading-normal",
  GeometricNormal: "geometric-normal",
  Roughness: "roughness",
  Metallic: "metallic",
  Occlusion: "occlusion",
  Emissive: "emissive",
  VirtualTextureWantedMip: "vt-wanted-mip",
  VirtualTextureActualMip: "vt-actual-mip",
  VirtualTextureFallback: "vt-fallback",
  VirtualTextureFallbackOverlay: "vt-fallback-overlay",
  VirtualTexturePages: "vt-pages",
  VirtualTexturePageOverlay: "vt-page-overlay",
  // ── 屏幕空间 AO (32-bit VBAO) ──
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
  // ── 直接光与阴影 (M3) ──
  DirectSun: "direct-sun",
  SunShadowVisibility: "sun-shadow-visibility",
  DirectLocal: "direct-local",
  DirectDiffuse: "direct-diffuse",
  DirectSpecular: "direct-specular",
  LightingTotalSplit: "lighting-total-split",
  // ── 世界几何与表面缓存 (M4) ──
  GiWorldGeometry: "gi-world-geometry",
  GiSurfaceCacheAlbedo: "gi-surface-cache-albedo",
  GiSurfaceCacheRadiance: "gi-surface-cache-radiance",
  GiWorldProbeIrradiance: "gi-world-probe-irradiance",
  // ── 间接光与 GI (M5) ──
  IndirectDiffuse: "indirect-diffuse",
  IndirectSpecular: "indirect-specular",
  GiDiffuse: "gi-diffuse",
  GiValidity: "gi-validity",
  GiTemporalSupport: "gi-temporal-support",
  GiProbeConfidence: "gi-probe-confidence",
  GiOverview: "gi-overview",
  // ── 精确光学与参与介质 (M6 / M7) ──
  OpticalClassification: "optical-classification",
  OpticalRadiance: "optical-radiance",
  MediaTransmittance: "media-transmittance",
  MediaInscatter: "media-inscatter",
  // ── 时域重建与能量闭合 (M8 / M9) ──
  Velocity: "velocity",
  TemporalDisocclusion: "temporal-disocclusion",
  HistoryValidity: "history-validity",
  Reactive: "reactive",
  LinearHdr: "linear-hdr",
  EnergyClosureError: "energy-closure-error"
} as const;

export type RenderDebugView = (typeof RenderDebugView)[keyof typeof RenderDebugView];

export type RenderDebugViewStatus = {
  view: RenderDebugView;
  label: string;
  status: "disabled" | "supported" | "unsupported";
  reason: string;
};

export const RENDER_DEBUG_VIEW_OPTIONS: readonly RenderDebugViewStatus[] = [
  descriptor(RenderDebugView.None, "关闭", "disabled", "不添加调试 Pass 或资源"),
  // ── 几何与可见性 ──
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
  descriptor(
    RenderDebugView.HzbMip,
    "HZB 深度金字塔",
    "supported",
    "显示当前帧构建的 UnifiedDepthPyramid (HZB) 实际保守深度"
  ),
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
    "当前主链没有逐像素层次 LOD level 输出"
  ),
  descriptor(
    RenderDebugView.RasterClassification,
    "SW / HW classification",
    "unsupported",
    "VisibilityKey 当前未携带互斥的 SW/HW 光栅分类位"
  ),
  // ── 材质与虚拟纹理 ──
  descriptor(
    RenderDebugView.MaterialId,
    "Material ID",
    "supported",
    "当前 Native raster directory 中的场景材质索引"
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
    RenderDebugView.GeometricNormal,
    "Geometric normal",
    "supported",
    "Opaque native triangle geometric normal (RT2 oct8), before normal mapping"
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
    "supported",
    "Opaque native metallic / specular F0 response derived from G-Buffer RT0 & RT1"
  ),
  descriptor(
    RenderDebugView.Occlusion,
    "Occlusion",
    "supported",
    "Opaque native combined occlusion (authored material AO × screen-space VBAO)"
  ),
  descriptor(
    RenderDebugView.Emissive,
    "Emissive",
    "supported",
    "Opaque native emissive radiance (exposure-normalized sRGB)"
  ),
  ...[
    [RenderDebugView.VirtualTextureWantedMip, "VT · Requested mip"],
    [RenderDebugView.VirtualTextureActualMip, "VT · Sampled mip"],
    [RenderDebugView.VirtualTextureFallback, "VT · Fallback levels"],
    [RenderDebugView.VirtualTextureFallbackOverlay, "VT · Material + fallback"],
    [RenderDebugView.VirtualTexturePages, "VT · Virtual pages"],
    [RenderDebugView.VirtualTexturePageOverlay, "VT · Material + page borders"]
  ].map(([view, label]) =>
    descriptor(
      view as RenderDebugView,
      label!,
      "supported",
      "Opaque native sample diagnostics for the selected VT source; actual participating trilinear lookups, before temporal reconstruction"
    )
  ),
  // ── 32-bit VBAO ──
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
    "AO · Spatial (Retired)",
    "unsupported",
    "Retired: 32-bit inline VBAO replaced legacy multi-pass AO spatial/temporal buffers"
  ),
  descriptor(
    RenderDebugView.AoTemporal,
    "AO · Temporal (Retired)",
    "unsupported",
    "Retired: 32-bit inline VBAO replaced legacy multi-pass AO spatial/temporal buffers"
  ),
  descriptor(
    RenderDebugView.AoRaw,
    "AO raw (Retired)",
    "unsupported",
    "Retired: 32-bit inline VBAO replaced legacy standalone AO raw buffer"
  ),
  descriptor(
    RenderDebugView.AoEdges,
    "AO edges (Retired)",
    "unsupported",
    "Retired: 32-bit inline VBAO replaced legacy XeGTAO edges buffer"
  ),
  descriptor(
    RenderDebugView.AoNormal,
    "AO view normal (Retired)",
    "unsupported",
    "Retired: 32-bit inline VBAO replaced legacy XeGTAO normal buffer"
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
      `AO view depth mip ${mip} (Retired)`,
      "unsupported",
      "Retired: 32-bit inline VBAO replaced legacy standalone AO depth pyramid"
    )
  ),
  // ── 直接光与阴影 ──
  descriptor(
    RenderDebugView.DirectSun,
    "Direct · Sun",
    "supported",
    "Isolated direct sun radiance (diffuse + specular + subsurface/coat, exposure-normalized sRGB)"
  ),
  descriptor(
    RenderDebugView.SunShadowVisibility,
    "Direct · Sun Shadow Vis",
    "supported",
    "Direct sun shadow visibility [0..1] (subtle green tint where N·L > 0, dark blue where back-facing N·L <= 0)"
  ),
  descriptor(
    RenderDebugView.DirectLocal,
    "Direct · Local / MegaLights",
    "supported",
    "Isolated local light / MegaLights direct radiance (exposure-normalized sRGB)"
  ),
  descriptor(
    RenderDebugView.DirectDiffuse,
    "Direct · Diffuse (Sun + Local)",
    "supported",
    "Isolated direct diffuse radiance from sun and active local lights"
  ),
  descriptor(
    RenderDebugView.DirectSpecular,
    "Direct · Specular (Sun + Local)",
    "supported",
    "Isolated direct specular radiance from sun and active local lights"
  ),
  descriptor(
    RenderDebugView.LightingTotalSplit,
    "Lighting · Direct vs Indirect RGB",
    "supported",
    "False-color energy split: R = direct sun, G = direct local, B = indirect (GI + reflection)"
  ),
  // ── 世界几何与表面缓存 ──
  descriptor(
    RenderDebugView.GiWorldGeometry,
    "World · HDDA Voxel Occupancy",
    "supported",
    "World HDDA coarse voxel occupancy & 20cm grid edges at primary hit (green=captured, yellow=uncaptured, magenta=missing)"
  ),
  descriptor(
    RenderDebugView.GiSurfaceCacheAlbedo,
    "World · Surface Cache Albedo",
    "supported",
    "Direct O(1) HddaSurfaceCache captured face albedo at primary hit (magenta=voxel missing, dark red=uncaptured face)"
  ),
  descriptor(
    RenderDebugView.GiSurfaceCacheRadiance,
    "World · Surface Cache Radiance",
    "supported",
    "Direct O(1) HddaSurfaceCache relit outgoing radiance at primary hit (exposure-normalized sRGB)"
  ),
  descriptor(
    RenderDebugView.GiWorldProbeIrradiance,
    "World · Probe Irradiance",
    "supported",
    "Direct World Radiance Probe Chebyshev-weighted irradiance sampled at primary hit (before screen-probe gather)"
  ),
  // ── 间接光与 GI ──
  descriptor(
    RenderDebugView.IndirectDiffuse,
    "GI · Indirect Diffuse (×Albedo)",
    "supported",
    "Final unified indirect diffuse contribution (world/screen GI + sky bounce × albedo, or IBL when GI off)"
  ),
  descriptor(
    RenderDebugView.IndirectSpecular,
    "GI · Indirect Specular (Glossy/Mirror)",
    "supported",
    "Final unified indirect specular contribution (screen/world glossy + exact delta mirror, or IBL when GI off)"
  ),
  descriptor(
    RenderDebugView.GiDiffuse,
    "GI · Raw Incident Irradiance",
    "supported",
    "Screen Probe raw incident irradiance E before albedo multiplication (isolates light transport from material albedo)"
  ),
  descriptor(
    RenderDebugView.GiValidity,
    "GI · Transport Completeness & Probe Validity",
    "supported",
    "Opaque deferred transport completeness & screen-probe validity: green = complete + valid, amber = partial probe support, red = invalid probe, magenta = incomplete incident/local visibility"
  ),
  descriptor(
    RenderDebugView.GiTemporalSupport,
    "GI · Temporal Convergence",
    "supported",
    "Screen Probe temporal history support (0..16 frames): red = fresh/disoccluded, yellow = converging, green = stable"
  ),
  descriptor(
    RenderDebugView.GiProbeConfidence,
    "GI · Screen-Probe Stability (Local Only)",
    "supported",
    "Local screen-probe interpolation × temporal support (magenta = incomplete incident/visibility; does NOT measure world surface-cache capture — use World · HDDA Voxel Occupancy)"
  ),
  descriptor(
    RenderDebugView.GiOverview,
    "GI · Overview (2×2)",
    "supported",
    "2×2 split-screen overview: TL=Indirect Diffuse, TR=Indirect Specular, BL=Raw Irradiance, BR=Completeness/Temporal"
  ),
  // ── 精确光学与参与介质 ──
  descriptor(
    RenderDebugView.OpticalClassification,
    "Optical · Opaque Mirror Lane Status",
    "supported",
    "Opaque deferred exact optical lane status (excludes downstream refractive glass pass): cyan = exact hit, orange = incomplete fallback, magenta = missing lane, dark-blue = inactive, dim-grey = non-optical opaque"
  ),
  descriptor(
    RenderDebugView.OpticalRadiance,
    "Optical · Opaque Exact Radiance",
    "supported",
    "Isolated opaque deferred exact mirror/delta radiance (excludes downstream refractive glass pass; exposure-normalized sRGB)"
  ),
  descriptor(
    RenderDebugView.MediaTransmittance,
    "Media · Physical Transmittance",
    "unsupported",
    "Legacy EnvironmentResolvePass has no independent optical transmittance AOV/product; deferred to Stage 2 unified participating-media domain."
  ),
  descriptor(
    RenderDebugView.MediaInscatter,
    "Media · Physical Inscatter",
    "unsupported",
    "Legacy EnvironmentResolvePass has no independent optical inscatter AOV/product; deferred to Stage 2 unified participating-media domain."
  ),
  // ── 时域重建与能量闭合 ──
  descriptor(RenderDebugView.Velocity, "Velocity", "supported", "方向映射为色相，屏幕空间速度映射为亮度"),
  descriptor(
    RenderDebugView.TemporalDisocclusion,
    "Temporal · Motion Path & Disocclusion",
    "supported",
    "Per-pixel velocity path: dark green=static, cyan=rigid, blue=dynamic, slate=sky, bright red=no-history/disoccluded, amber=sentinel"
  ),
  descriptor(
    RenderDebugView.HistoryValidity,
    "History validity",
    "supported",
    "Native TemporalFacts：绿色 motion-valid，红色 invalid motion，蓝色 hard replacement"
  ),
  descriptor(RenderDebugView.Reactive, "Reactive", "supported", "显示软 reactive；不包含局部 hard rejection"),
  descriptor(
    RenderDebugView.LinearHdr,
    "Linear HDR",
    "supported",
    "显示 tonemap/exposure 前 working-linear scene color"
  ),
  descriptor(
    RenderDebugView.EnergyClosureError,
    "Closure · Energy Error & NaN/Neg",
    "supported",
    "Stage A opaque energy closure |sum(terms)-color| heatmap (black=exact, inferno=residual, bright magenta=NaN/Inf/Negative)"
  )
];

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
