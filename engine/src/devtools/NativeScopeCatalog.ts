import type { ScopeDescriptor } from "./MetricCatalog.js";
/** Static source call-site identities; labels and runtime strings never classify work. */
export const NATIVE_SCOPE_CATALOG: readonly ScopeDescriptor[] = [
  {
    id: 1,
    owner: "Command",
    name: "Constructed compute pass",
    domain: "gpu",
    role: "production"
  },
  {
    id: 2,
    owner: "Command",
    name: "Constructed render pass",
    domain: "gpu",
    role: "production"
  },
  {
    id: 10,
    owner: "Renderer",
    name: "Scene prepare",
    domain: "cpu",
    role: "production"
  },
  {
    id: 11,
    owner: "Renderer",
    name: "View prepare (synchronous segment)",
    domain: "cpu",
    role: "production"
  },
  {
    id: 12,
    owner: "FrameGraph",
    name: "Pass encode",
    domain: "cpu",
    role: "production"
  },
  {
    id: 13,
    owner: "FrameGraph",
    name: "Compile",
    domain: "cpu",
    role: "production"
  },
  {
    id: 14,
    owner: "FrameGraph",
    name: "Execute",
    domain: "cpu",
    role: "production"
  },
  {
    id: 15,
    owner: "Renderer",
    name: "Surfel GI preparation wait (async wall, not CPU busy)",
    domain: "cpu",
    role: "production"
  },
  {
    id: 100,
    owner: "GeometryQueryCoverage",
    name: "GeometryQueryCoverage/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 101,
    owner: "GeometryQueryTransforms",
    name: "GeometryQueryTransforms/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 102,
    owner: "GeometryQueryWorkingSet",
    name: "GeometryQueryWorkingSet/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 103,
    owner: "GeometryQueryWorkingSet",
    name: "GeometryQueryWorkingSet/encode/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 104,
    owner: "ImageTextureTranscoder",
    name: "ImageTextureTranscoder/#recordInputs/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 105,
    owner: "ImageTextureTranscoder",
    name: "ImageTextureTranscoder/#recordInputs/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 106,
    owner: "ImageTextureTranscoder",
    name: "ImageTextureTranscoder/#recordInputs/render-3",
    domain: "gpu",
    role: "production"
  },
  {
    id: 107,
    owner: "ImageTextureTranscoder",
    name: "ImageTextureTranscoder/#recordInputs/compute-4",
    domain: "gpu",
    role: "production"
  },
  {
    id: 108,
    owner: "ImageTextureTranscoder",
    name: "ImageTextureTranscoder/#recordInputs/compute-5",
    domain: "gpu",
    role: "production"
  },
  {
    id: 111,
    owner: "MipmapGenerator",
    name: "MipmapGenerator/encodeFilterPass/render-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 112,
    owner: "VirtualTextureFeedback",
    name: "VirtualTextureFeedback/end/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 113,
    owner: "VirtualTextureFeedback",
    name: "VirtualTextureFeedback/end/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 114,
    owner: "FrameGeometryVertices",
    name: "FrameGeometryVertices/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 115,
    owner: "FrameGeometryVertices",
    name: "FrameGeometryVertices/encodeRecovery/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 116,
    owner: "FrameInstanceTransforms",
    name: "FrameInstanceTransforms/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 117,
    owner: "HierarchicalWorkGenerator",
    name: "HierarchicalWorkGenerator/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 118,
    owner: "HierarchicalWorkGenerator",
    name: "HierarchicalWorkGenerator/encode/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 119,
    owner: "HierarchicalWorkGenerator",
    name: "HierarchicalWorkGenerator/encode/compute-3",
    domain: "gpu",
    role: "production"
  },
  {
    id: 120,
    owner: "HierarchicalWorkGenerator",
    name: "HierarchicalWorkGenerator/encode/compute-4",
    domain: "gpu",
    role: "production"
  },
  {
    id: 121,
    owner: "HierarchicalWorkGenerator",
    name: "HierarchicalWorkGenerator/encode/compute-5",
    domain: "gpu",
    role: "production"
  },
  {
    id: 122,
    owner: "HierarchicalZBuffer",
    name: "HierarchicalZBuffer/build/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 123,
    owner: "MeshletWorkCandidate",
    name: "MeshletWorkCandidate/encodeRisk/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 124,
    owner: "MeshletWorkCandidate",
    name: "MeshletWorkCandidate/encodeDirect/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 125,
    owner: "MeshletWorkCandidate",
    name: "MeshletWorkCandidate/encode/compute-3",
    domain: "gpu",
    role: "production"
  },
  {
    id: 126,
    owner: "MeshletWorkCandidate",
    name: "MeshletWorkCandidate/encode/compute-4",
    domain: "gpu",
    role: "production"
  },
  {
    id: 127,
    owner: "ShadowMeshletBounds",
    name: "ShadowMeshletBounds/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 128,
    owner: "ShadowMeshletBounds",
    name: "ShadowMeshletBounds/encode/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 129,
    owner: "ShadowTileDomain",
    name: "ShadowTileDomain/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 130,
    owner: "TemporalOcclusionWork",
    name: "TemporalOcclusionWork/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 131,
    owner: "XeGtaoFilterPass",
    name: "XeGtaoFilterPass/fixedFilter",
    domain: "gpu",
    role: "production"
  },
  {
    id: 132,
    owner: "XeGtaoFilterPass",
    name: "XeGtaoFilterPass/fullResolve",
    domain: "gpu",
    role: "production"
  },
  {
    id: 133,
    owner: "XeGtaoMainPass",
    name: "XeGtaoMainPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 134,
    owner: "XeGtaoPreparationPass",
    name: "XeGtaoPreparationPass/dispatch/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 135,
    owner: "AtmosphereLutResources",
    name: "AtmosphereLutResources/record/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 136,
    owner: "PhysicalSkyIblResources",
    name: "PhysicalSkyIblResources/record/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 139,
    owner: "WorldRayBvh",
    name: "WorldRayBvh/encodeBuild/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 140,
    owner: "WorldRayBvh",
    name: "WorldRayBvh/encodeBuild/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 141,
    owner: "WorldRayBvh",
    name: "WorldRayBvh/encodeBuild/compute-3",
    domain: "gpu",
    role: "production"
  },
  {
    id: 156,
    owner: "WorldRayGeometry",
    name: "WorldRayGeometry/encodeBounds/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 162,
    owner: "LocalLightWorkGenerator",
    name: "LocalLightWorkGenerator/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 163,
    owner: "LocalLightWorkGenerator",
    name: "LocalLightWorkGenerator/encode/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 164,
    owner: "AerialPerspectivePass",
    name: "AerialPerspectivePass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 166,
    owner: "AuthoredEnvironmentBackgroundPass",
    name: "AuthoredEnvironmentBackgroundPass/addToGraph/render-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 167,
    owner: "BloomPass",
    name: "BloomPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 168,
    owner: "BloomPass",
    name: "BloomPass/addToGraph/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 169,
    owner: "BloomPass",
    name: "BloomPass/addToGraph/compute-3",
    domain: "gpu",
    role: "production"
  },
  {
    id: 170,
    owner: "BloomPass",
    name: "BloomPass/addToGraph/compute-4",
    domain: "gpu",
    role: "production"
  },
  {
    id: 171,
    owner: "PhysicalSkyPass",
    name: "PhysicalSkyPass/addToGraph/render-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 172,
    owner: "Fsr3AccumulatePass",
    name: "Fsr3AccumulatePass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 173,
    owner: "Fsr3LumaInstabilityPass",
    name: "Fsr3LumaInstabilityPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 174,
    owner: "Fsr3LumaPyramidPass",
    name: "Fsr3LumaPyramidPass/dispatch/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 175,
    owner: "Fsr3PrepareInputsPass",
    name: "Fsr3PrepareInputsPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 176,
    owner: "Fsr3PrepareReactivityPass",
    name: "Fsr3PrepareReactivityPass/addToGraph/render-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 177,
    owner: "Fsr3PrepareReactivityPass",
    name: "Fsr3PrepareReactivityPass/addToGraph/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 178,
    owner: "Fsr3RcasPass",
    name: "Fsr3RcasPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 179,
    owner: "Fsr3ShadingChangePass",
    name: "Fsr3ShadingChangePass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 180,
    owner: "Fsr3ShadingChangePyramidPass",
    name: "Fsr3ShadingChangePyramidPass/dispatch/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 181,
    owner: "Fsr3UpscalerRuntime",
    name: "Fsr3UpscalerRuntime/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 182,
    owner: "FrameProgramLowering",
    name: "FrameProgramLowering/compileEmptyGraph/render-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 183,
    owner: "SssrDebug",
    name: "SssrDebug/encode/render-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 184,
    owner: "SssrRuntime",
    name: "SssrRuntime/dispatch/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 185,
    owner: "SssrRuntime",
    name: "SssrRuntime/dispatchCommon/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 186,
    owner: "NativeExecutionBins",
    name: "NativeExecutionBins/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 187,
    owner: "NativeRasterWorkPartitions",
    name: "NativeRasterWorkPartitions/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 188,
    owner: "NativeVisibilityPass",
    name: "NativeVisibilityPass/encode/render-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 190,
    owner: "SurfacePresentPass",
    name: "SurfacePresentPass/addToGraph/render-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 191,
    owner: "NativeSurface",
    name: "NativeSurface/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 192,
    owner: "NativeSurface",
    name: "NativeSurface/encode/render-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 193,
    owner: "NativeSurface",
    name: "NativeSurface/encode/compute-3",
    domain: "gpu",
    role: "production"
  },
  {
    id: 194,
    owner: "GpuRadiometryPass",
    name: "GpuRadiometryPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 195,
    owner: "GpuRadiometryPass",
    name: "GpuRadiometryPass/addToGraph/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 196,
    owner: "NativeTemporalSeed",
    name: "NativeTemporalSeed/addClassification/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 198,
    owner: "VsmAllocatePagesPass",
    name: "VsmAllocatePagesPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 199,
    owner: "VsmAtlasRasterPass",
    name: "VsmAtlasRasterPass/addToGraph/render-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 200,
    owner: "VsmAtlasRasterPass",
    name: "VsmAtlasRasterPass/addToGraph/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 201,
    owner: "VsmAtlasRasterPass",
    name: "VsmAtlasRasterPass/addToGraph/compute-3",
    domain: "gpu",
    role: "production"
  },
  {
    id: 202,
    owner: "VsmDepthBoundsPass",
    name: "VsmDepthBoundsPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 203,
    owner: "VsmDepthBoundsPass",
    name: "VsmDepthBoundsPass/addToGraph/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 204,
    owner: "VsmDepthBoundsPass",
    name: "VsmDepthBoundsPass/addToGraph/compute-3",
    domain: "gpu",
    role: "production"
  },
  {
    id: 205,
    owner: "VsmGeometryRaster",
    name: "VsmGeometryRaster/encode/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 206,
    owner: "VsmGeometryRaster",
    name: "VsmGeometryRaster/encode/compute-2",
    domain: "gpu",
    role: "production"
  },
  {
    id: 207,
    owner: "VsmGeometryRaster",
    name: "VsmGeometryRaster/encode/compute-3",
    domain: "gpu",
    role: "production"
  },
  {
    id: 208,
    owner: "VsmInvalidationPass",
    name: "VsmInvalidationPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 209,
    owner: "VsmReceiverDemandPass",
    name: "VsmReceiverDemandPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 210,
    owner: "VsmSamplingPublicationPass",
    name: "VsmSamplingPublicationPass/addToGraph/compute-1",
    domain: "gpu",
    role: "production"
  },
  {
    id: 213,
    owner: "GpuAuthoredEnvironment",
    name: "GpuAuthoredEnvironment/constructComputePass/213",
    domain: "gpu",
    role: "production"
  },
  {
    id: 214,
    owner: "GPUDatabase",
    name: "GPUDatabase/constructComputePass/214",
    domain: "gpu",
    role: "production"
  },
  {
    id: 215,
    owner: "GPUIndexedRecordTable",
    name: "GPUIndexedRecordTable/constructComputePass/215",
    domain: "gpu",
    role: "production"
  },
  {
    id: 222,
    owner: "RenderDebugViewPass",
    name: "RenderDebugViewPass/constructRenderPass/222",
    domain: "gpu",
    role: "production"
  },
  {
    id: 225,
    owner: "VisibilityCounterPass",
    name: "VisibilityCounterPass/constructComputePass/225",
    domain: "gpu",
    role: "instrumentation"
  },
  { id: 244, owner: "XeGtaoTemporal", name: "XeGTAO/Temporal scalar", domain: "gpu", role: "production" },
  ...[
    [245, "Geometry/frozen instances"], [246, "Geometry/batch control"],
    [247, "Geometry/first traversal"], [248, "Geometry/HZB recovery traversal"],
    [249, "Geometry/packet arguments"], [250, "Geometry/packet bin counts"],
    [251, "Geometry/packet prefix"], [252, "Geometry/resident index output"],
    [253, "HZB/conditional final arguments"], [254, "Geometry/packet completion"],
    [255, "Geometry/indexed raster"]
  ].map(([id, name]) => ({ id: id as number, name: name as string,
    owner: "ViewGeometryExecution", domain: "gpu" as const, role: "production" as const })),
  { id: 227, owner: "Command", name: "Complete command GPU span", domain: "gpu", role: "instrumentation" },
  ...["Initialize", "Prepare", "Find Missing", "Age", "Allocate", "Arguments",
    "Grid Clear", "Grid Count", "Grid Scan", "Grid Collect", "Grid Prefix", "Grid Merge", "Grid Scatter",
    "Integrate (WorldRay + Radial)", "Resolve", "Lifecycle"].map((name, index) => ({
    id: 228 + index, owner: "SurfelGI", name: `SurfelGI/${name}`, domain: "gpu" as const, role: "production" as const
  }))
];
