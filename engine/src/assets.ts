export { SOURCE_DEFAULT_MATERIAL_ID, createSourceGeometry } from "./assets/SourceGeometry.js";
export type { ImageKernelSource } from "./gpu/ImageTextureTranscoder.js";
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
export { load_gltf } from "./loaders/load_gltf.js";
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
export { loadProductModel } from "./loaders/loadProductModel.js";
export { loadAssetRelease, AssetReleaseScene } from "./loaders/loadAssetRelease.js";
export { AssetRelease } from "./assets/AssetRelease.js";
export type { LoadProductModelOptions } from "./loaders/loadProductModel.js";
export type { ModelContentSource, ModelProductTask, ModelProductAppearance } from "./assets/ModelAsset.js";
export type {
  ModelNodeInput,
  ModelNodeDefinition,
  ModelPrimitiveInput,
  ModelPrimitiveDefinition
} from "./assets/ModelDefinition.js";
export type {
  GeometryProductProviderV1,
  GeometryProductRevisionSourceV1,
  GeometryProductDescriptorV1
} from "./assets/geometry-product/GeometryProductV1.js";
export {
  MemoryWebGeometryPageSpillStoreV1,
  OpfsWebGeometryPageSpillStoreV1
} from "./assets/geometry-product/WebGeometryPageSpillStoreV1.js";
export type { WebGeometryPageSpillStoreV1 } from "./assets/geometry-product/WebGeometryPageSpillStoreV1.js";
