export { loadModel } from "./loaders/loadModel.js";
export type { LoadModelOptions } from "./loaders/loadModel.js";
export { loadProductModel } from "./loaders/loadProductModel.js";
export { ModelAsset } from "./assets/ModelAsset.js";
export { ModelDefinition } from "./assets/ModelDefinition.js";
export { ModelInstance } from "./scene/ModelInstance.js";
export { InstanceSet } from "./scene/InstanceSet.js";
export type {
  RenderSource,
  RenderSourceRecords,
  RenderSourceChanges,
  RenderSourceSnapshot
} from "./scene/RenderSource.js";
/**
 * 公共 API 入口：集中导出渲染器、场景、资源加载和基础类型。
 */

export { Geometry } from "./geometry/Geometry.js";
export { BoxGeometry, buildBoxSourceGeometry } from "./geometry/BoxGeometry.js";
export { SOURCE_DEFAULT_MATERIAL_ID, createSourceGeometry } from "./assets/SourceGeometry.js";
export type {
  SourceAlphaMode,
  SourceGeometry,
  SourceGeometryBounds,
  SourceGeometryInput,
  SourceMaterialRange,
  SourceNumericArray,
  SourceVertexDataType,
  SourceVertexStream,
  SourceVertexStreamInput
} from "./assets/SourceGeometry.js";
export { ImageTextureSource } from "./assets/ImageTextureSource.js";
export type { ImageKernelSource } from "./gpu/ImageTextureTranscoder.js";
export { WebCookClient } from "./assets/web-cook/WebCookClient.js";
export type { WebCookClientEvidence, WebCookClientOptions } from "./assets/web-cook/WebCookClient.js";
export { WebCookRuntimeAsset } from "./assets/web-cook/WebCookRuntimeAsset.js";
export type { WebCookSceneCatalogSnapshot, WebCookProgress } from "./assets/web-cook/WebCookClient.js";
export {
  webCookCatalogSceneBounds,
  webCookCatalogSceneFraming
} from "./assets/web-cook/WebCookSceneBounds.js";
export type {
  WebCookCatalogSceneFramingOptionsV1,
  WebCookCatalogSceneFramingV1,
  WebCookSceneBoundsV1,
  WebCookSceneBoundsSourceV1
} from "./assets/web-cook/WebCookSceneBounds.js";
export type { WebCookBootstrapOptions } from "./assets/web-cook/protocol/CookSessionProtocol.js";
export {
  createWebCookSceneSource,
  createWebCookSceneSourceAsync
} from "./assets/web-cook/WebCookSceneSource.js";
export type {
  WebCookSceneSourceOptions,
  WebCookSceneSourceResult
} from "./assets/web-cook/WebCookSceneSource.js";
export { load_oegpack_product, OegPackProductAsset } from "./assets/geometry-product/OegPackProductAsset.js";
export type {
  OegPackProductAssetEvidenceV1,
  OegPackProductAssetOptions,
  OegPackProductSourceSelectionV4
} from "./assets/geometry-product/OegPackProductAsset.js";
export { createOegPackSceneSource } from "./assets/geometry-product/OegPackSceneSourceV1.js";
export {
  OEGPACK_SCENE_MANIFEST_SCHEMA_V4,
  OegPackSceneManifestError,
  parseOegPackSceneManifestV4,
  resolveOegPackScenePackUrlV4
} from "./assets/geometry-product/OegPackSceneManifestV4.js";
export type {
  OegPackSceneManifestAssetV4,
  OegPackSceneManifestInstanceV4,
  OegPackSceneManifestPackV4,
  OegPackSceneManifestV4
} from "./assets/geometry-product/OegPackSceneManifestV4.js";
export {
  buildVirtualGeometrySceneSourceV1,
  mergeVirtualGeometryProductSceneSourcesV1
} from "./assets/geometry-product/VirtualGeometrySceneSourceV1.js";
export type {
  VirtualGeometryProductScenePartV1,
  VirtualGeometrySceneInstanceV1,
  VirtualGeometrySceneSourceOptionsV1,
  VirtualGeometrySceneSourceResultV1
} from "./assets/geometry-product/VirtualGeometrySceneSourceV1.js";
export {
  canonicalizeSceneGeometryV1,
  cookSceneGeometryProductV1
} from "./assets/geometry-product/SceneGeometryCanonicalizerV1.js";
export type {
  SceneGeometryCanonicalizationV1,
  SceneGeometryProductOptions,
  CookedSceneGeometryProductV1
} from "./assets/geometry-product/SceneGeometryCanonicalizerV1.js";
export { createDefaultWebGeometryCookerModule } from "./assets/web-cook/wasm/WebGeometryCookerAbi.js";
export {
  createWebCookWorker,
  createWebCookWorkerPool,
  createDefaultWebCookWorker
} from "./assets/web-cook/WebCookWorkerFactory.js";
export type {
  DefaultWebCookWorkerFactoryOptions,
  WebCookWorkerFactoryOptions,
  WebCookRuntimeProfileCapability
} from "./assets/web-cook/WebCookWorkerFactory.js";
export { resolveWebCookRuntimeProfile } from "./assets/web-cook/WebCookWorkerFactory.js";
export {
  DEFAULT_GEOMETRY_WORK_BUDGET,
  GeometryAdaptiveSseController,
  normalizeGeometryWorkBudget
} from "./render/GeometryWorkBudget.js";
export type {
  GeometryAdaptiveSseOptions,
  GeometryBudgetMode,
  GeometryWorkBudget,
  GeometryWorkSample
} from "./render/GeometryWorkBudget.js";
export type {
  GpuSceneEvidence,
  InstanceMaterialPatch,
  InstancePatchBatch,
  InstancePatchResult,
  InstanceStaticPatch,
  InstanceVisibilityPatch,
  InstanceSetHandle,
  InstanceSource,
  InstanceTransformPatch
} from "./gpu/GpuScene.js";
export { INSTANCE_SOURCE_FLAGS } from "./gpu/GpuScene.js";
export type { GraphicsOwnerCreationEvidence } from "./gpu/GraphicsContext.js";
export type {
  WebGpuApiProbes,
  WebGpuCapabilityRecord,
  WebGpuSpecializationRecord
} from "./gpu/WebGpuCapabilityRecord.js";
export { Camera } from "./camera/Camera.js";
export { DirectionalLight } from "./light/DirectionalLight.js";
export { Light } from "./light/Light.js";
export { Mesh } from "./scene/Mesh.js";
export { Node3D } from "./scene/Node3D.js";
export { FirstPersonControls } from "./camera/FirstPersonControls.js";
export type {
  FirstPersonControlsEvent,
  FirstPersonControlsListener,
  LookInteractionStyle
} from "./camera/FirstPersonControls.js";
export { OrbitControls } from "./camera/OrbitControls.js";
export { PerspectiveCamera } from "./camera/PerspectiveCamera.js";
export { PointLight } from "./light/PointLight.js";
export { ProjectionMappingType } from "./loaders/ProjectionMappingType.js";
export { View } from "./render/View.js";
export type { ViewOptions, ViewTarget } from "./render/View.js";
export { Renderer, type RendererCapabilities } from "./render/Renderer.js";
export {
  DEFAULT_RENDERER_CONFIG,
  mergeRendererConfig,
  validateRendererConfig
} from "./render/RendererConfig.js";
export type { RendererConfig } from "./render/RendererConfig.js";
export {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  resolveAmbientOcclusionSettings,
  type AmbientOcclusionSettings
} from "./render/ao/AmbientOcclusionSettings.js";
export { DEFAULT_EXPOSURE_SETTINGS } from "./render/temporal/ExposureSettings.js";
export type { ExposureSettings, ExposureDiagnostics } from "./render/temporal/ExposureSettings.js";
export { Scene } from "./scene/Scene.js";
export type { SceneChangeSnapshot, SceneTransformChange } from "./scene/SceneChangeSet.js";
export { AnimationChannel } from "./animation/AnimationChannel.js";
export { AnimationClip } from "./animation/AnimationClip.js";
export { Material } from "./material/Material.js";
export { DrawMode, DrawSide, TransparencyMode } from "./material/enums.js";
export { Texture } from "./texture/Texture.js";
export { DataType, TextureImage } from "./texture/Texture.js";
export type { DataTypeName } from "./texture/Texture.js";
export { TextureFlags } from "./texture/TextureFlags.js";
export { SpotLight } from "./light/SpotLight.js";
export { StandardMaterial } from "./material/StandardMaterial.js";
export { AppearanceMaterialDefinition } from "./material/AppearanceMaterialDefinition.js";
export { AppearanceGraphBuilder, snapshotAppearanceTexture } from "./material/AppearanceGraph.js";
export type {
  AppearanceGraph,
  AppearanceNode,
  AppearanceRef,
  AppearanceRange,
  AppearanceTextureBinding
} from "./material/AppearanceGraph.js";
export { compileAppearanceGraph } from "./material/AppearanceGraphCompiler.js";
export type { CompiledAppearanceGraph } from "./material/AppearanceGraphCompiler.js";
export { cookAppearanceMipProduct } from "./material/AppearanceMipCooker.js";
export type {
  AppearanceBakeOptions,
  AppearanceCookedProduct,
  AppearanceSourceFootprint
} from "./material/AppearanceMipCooker.js";
export { cookAppearanceNormalProduct } from "./material/AppearanceNormalCooker.js";
export type { AppearanceNormalBakePair } from "./material/AppearanceNormalCooker.js";
export { openAppearanceAssetPackage, writeAppearanceAssetPackage } from "./assets/AppearanceAssetPackage.js";
export type { AppearanceAssetPackage, AppearanceAssetSource } from "./assets/AppearanceAssetPackage.js";
export { load_environment_avif } from "./loaders/load_environment_avif.js";
export { load_environment_map } from "./loaders/load_environment_map.js";
export { load_gltf, load_gltf_web_product } from "./loaders/load_gltf.js";
export type { LoadGltfOptions } from "./loaders/load_gltf.js";
export { openGlbRangeSource } from "./loaders/gltf/streaming/GlbRangeSource.js";
export type {
  GlbBufferDescriptor,
  GlbRangeReadableSource,
  GlbRangeSourceOptions,
  GlbSourceIdentity
} from "./loaders/gltf/streaming/GlbRangeSource.js";
export { buildGlbSceneCatalog } from "./loaders/gltf/streaming/GlbSceneCatalog.js";
export type {
  GlbByteRange,
  GlbCookPrimitive,
  GlbSceneCatalog
} from "./loaders/gltf/streaming/GlbSceneCatalog.js";
export { load_usd } from "./loaders/load_usd.js";
export {
  RENDER_DEBUG_VIEW_OPTIONS,
  RenderDebugView,
  getRenderDebugViewStatus,
  isRenderableRenderDebugView
} from "./debug/RenderDebugView.js";
export type {
  RenderDebugViewStatus,
  RenderDebugView as RenderDebugViewName
} from "./debug/RenderDebugView.js";

export type { PhysicalLightingDiagnostic } from "./render/environment/PhysicalEnvironmentState.js";
export type { VsmResourceBudget } from "./render/vsm/VsmCapabilities.js";
export {
  VSM_DEFAULT_SETTINGS,
  type VsmSettings,
  type VsmDebugView,
  type VsmFilterMode
} from "./render/vsm/VsmSettings.js";

export {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  type ScreenSpaceReflectionsSettings
} from "./render/reflections/ScreenSpaceReflectionsSettings.js";
export type { SssrMemorySettings } from "./render/reflections/SssrAbi.js";
export {
  SURFACE_CACHE_GI_DEFAULTS,
  SURFACE_CACHE_GI_PRESETS,
  surfaceCacheGiSettings,
  type SurfaceCacheGiSettings
} from "./render/gi/SurfaceCacheGiSettings.js";
export {
  MetricCatalog,
  DevToolsRuntime,
  readDevToolsFrames,
  nativeScopeSummary,
  prepareRendererProfile,
  DEFAULT_RENDERER_DEVTOOLS_BUDGET,
  CAPTURE_FORMAT,
  CAPTURE_SCHEMA_VERSION,
  parseCaptureJson,
  validateCaptureDocument,
  compareCaptures,
  exportCaptureTraces
} from "./devtools/index.js";
export type {
  FrameContext,
  FrameHandle,
  FrameKey,
  IssuedSubmission,
  InstrumentationProfile,
  MetricDescriptor,
  MetricSelection,
  PreparedProfile,
  SampleStatus,
  SampleValue,
  ScopeDescriptor,
  AsyncSampleTicket,
  StoreBudget,
  SubmittedSampleTicket,
  CaptureStart,
  CaptureState,
  CaptureParseLimits,
  CaptureDocument,
  CaptureConditions,
  CaptureComparison,
  CaptureComparisonRow,
  CaptureDistribution,
  ComparisonCondition,
  ComparisonSide,
  CaptureTraceFile,
  CaptureLimits,
  CapturedConfiguration,
  CapturedControlEvent,
  CapturedFrame,
  CapturedJob,
  CapturedMetricSample,
  CapturedObservation,
  CapturedRange,
  CapturedTiming,
  CapturedTopology,
  SourceRef,
  DevToolsMode,
  DevToolsRuntimeOptions,
  CaptureReceipt,
  ReadonlyFrameCursor,
  RuntimeCapacities,
  RuntimeFrame,
  GpuNativeScope,
  GpuMetricField,
  GpuMetricReadbackOptions
} from "./devtools/index.js";

export { summarizeMetricCoverage } from "./devtools/Statistics.js";

// Optional DOM UI; mounting/subscription is explicit and never part of rendering.
export { mountDevTools, DevToolsPanel } from "./devtools-ui/index.js";
export type {
  DevToolsPort,
  DevToolsReadPort,
  DevToolsControlPort,
  RendererControlRequest,
  ControlReceipt,
  DevToolsProfile
} from "./devtools/DevToolsPort.js";
export type { FrameOverview } from "./devtools/FrameStore.js";
