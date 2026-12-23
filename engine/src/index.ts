export { loadModel } from "./loaders/loadModel.js";
export type { LoadModelOptions } from "./loaders/loadModel.js";
export { loadOprcScene } from "./loaders/loadOprcScene.js";
export type {
  LoadOprcSceneOptions,
  OprcLoadedScene,
  OprcSceneFraming
} from "./loaders/loadOprcScene.js";
export { ModelAsset } from "./assets/ModelAsset.js";
export { createProceduralModel, proceduralModelKey } from "./assets/geometry-product/ProceduralModel.js";
export {
  ProceduralMaterialBaker,
  bakeProceduralMaterialSetCpu,
  createStandardMaterialFromProceduralSet,
  type BakedProceduralTextureSet,
  type ProceduralBakeBatchResult,
  type ProceduralMaterialKind,
  type ProceduralMaterialRecipe,
  type ProceduralStandardMaterialOptions
} from "./procedural/ProceduralMaterialBaker.js";
export {
  buildProceduralConiferTree,
  buildProceduralTerrainField,
  composeInstanceMatrix4,
  createBeveledBoxPart,
  createCylinderPart,
  createDeterministicRng,
  createLathePart,
  createSteelHBeamPart,
  createStratifiedRockPart,
  createTubeSweepPart,
  finalizeProceduralGeometry,
  mergeProceduralParts,
  transformPart,
  type BiomePlacement,
  type HardSurfaceStyleOptions,
  type PartTransform,
  type ProceduralConiferTreeOptions,
  type ProceduralConiferTreeResult,
  type ProceduralPart,
  type ProceduralTerrainOptions,
  type ProceduralTerrainResult,
  type StratifiedRockOptions,
  type Vec2Tuple,
  type Vec3Tuple
} from "./procedural/ProceduralGeometrySdk.js";
export { ModelDefinition } from "./assets/ModelDefinition.js";
export { ModelInstance } from "./scene/ModelInstance.js";
export type { ModelNodeHandle } from "./scene/ModelInstance.js";
export { InstanceSet } from "./scene/InstanceSet.js";
export { Geometry } from "./geometry/Geometry.js";
export { BoxGeometry, buildBoxSourceGeometry } from "./geometry/BoxGeometry.js";
export { ImageTextureSource } from "./assets/ImageTextureSource.js";
export { Camera } from "./camera/Camera.js";
export { DirectionalLight } from "./light/DirectionalLight.js";
export { Light } from "./light/Light.js";
export { Mesh } from "./scene/Mesh.js";
export { Node3D } from "./scene/Node3D.js";
export type { NodeParent } from "./scene/Node3D.js";
export { FirstPersonControls } from "./camera/FirstPersonControls.js";
export type {
  FirstPersonControlsEvent,
  FirstPersonControlsListener,
  LookInteractionStyle,
} from "./camera/FirstPersonControls.js";
export { OrbitControls } from "./camera/OrbitControls.js";
export { PerspectiveCamera } from "./camera/PerspectiveCamera.js";
export { PointLight } from "./light/PointLight.js";
export { RectAreaLight, type RectAreaLightRole } from "./light/RectAreaLight.js";
export { ProjectionMappingType } from "./loaders/ProjectionMappingType.js";
export { View } from "./render/View.js";
export type { ViewOptions, ViewTarget } from "./render/View.js";
export {
  Renderer,
  type AssetReleaseRenderOptions,
  type RendererCapabilities,
  type RendererInitializeOptions
} from "./render/Renderer.js";
export {
  BALANCED_TSR_RENDERER_CONFIG,
  DEFAULT_RENDERER_CONFIG,
  MINIMAL_RENDERER_CONFIG,
  RENDERER_PRESETS,
  RENDER_QUALITY_PRESETS,
  STANDARD_EXPOSURE_SETTINGS,
  STANDARD_RENDERER_CONFIG,
  computeSmoothMotionSseScale,
  mergeRendererConfig,
  resolveRenderQualityPreset,
  resolveRendererPreset,
  validateRendererConfig,
} from "./render/RendererConfig.js";
export type { RenderQuality, RenderQualityPreset, RendererConfig, RendererPreset } from "./render/RendererConfig.js";
export type { FoliageSettings } from "./render/foliage/FoliageSettings.js";
export {
  FoliageWindInput,
  type FoliageWindPatch,
  type FoliageWindSnapshot,
} from "./render/foliage/WindState.js";
export {
  OctahedralImpostorAtlas,
  type OctahedralImpostorAtlasBindings,
  type OctahedralImpostorAtlasConfig,
  type OctahedralImpostorHandle,
} from "./render/foliage/OctahedralImpostorAtlas.js";
export {
  bakeOctahedralImpostor,
  readbackOctahedralImpostorMip0,
  uploadPrebakedOctahedralImpostors,
  type BakeOctahedralImpostorOptions,
  type ImpostorBakeSubmesh,
  type OctahedralImpostorMip0Readback,
  type PrebakedOctahedralImpostorBundle,
  type PrebakedOctahedralImpostorLayer,
  type UploadPrebakedOctahedralImpostorsOptions,
} from "./render/foliage/OctahedralImpostorBaker.js";
export {
  octaHemiEncodeCpu,
  octaHemiDecodeCpu,
  computeImpostorFrameBasisCpu,
  computeImpostorTriangleCpu,
  decideImpostorTrackCpu,
} from "./shaders/foliage/octahedral_impostor.js";
export {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  resolveAmbientOcclusionSettings,
  type AmbientOcclusionSettings,
  type AmbientOcclusionMode,
} from "./render/ao/AmbientOcclusionSettings.js";
export { DEFAULT_EXPOSURE_SETTINGS } from "./render/temporal/ExposureSettings.js";
export type { ExposureSettings, ExposureDiagnostics } from "./render/temporal/ExposureSettings.js";
export { DEFAULT_LENS_FLARE_SETTINGS } from "./render/passes/BloomPass.js";
export type { LensFlareSettings } from "./render/passes/BloomPass.js";
export {
  DEFAULT_BLOOM_SETTINGS,
  DEFAULT_COLOR_GRADING_SETTINGS,
  DEFAULT_DEPTH_OF_FIELD_SETTINGS,
  DEFAULT_FILM_FINISH_SETTINGS,
  DEFAULT_LOCAL_EXPOSURE_SETTINGS,
  DEFAULT_MOTION_BLUR_SETTINGS,
  DEFAULT_POST_PROCESS_SETTINGS,
  STANDARD_POST_PROCESS_SETTINGS,
  PostProcessState,
  getPostProcessPreset,
  normalizePostProcessSettings
} from "./render/post/PostProcessSettings.js";
export type {
  BloomCompositeMode,
  BloomSettings,
  ColorGradingSettings,
  DepthOfFieldSettings,
  FilmFinishSettings,
  LocalExposureSettings,
  LutApplicationSpace,
  MotionBlurSettings,
  PostProcessPresetId,
  PostProcessSettings,
  PostProcessSettingsUpdate,
  ToneMappingMode
} from "./render/post/PostProcessSettings.js";
export {
  generateCubeLutText,
  parseCubeLut,
  sampleCubeLutTetrahedral
} from "./render/post/CubeLutParser.js";
export type { CubeLut3D, RgbTuple } from "./render/post/CubeLutParser.js";
export { Scene, SceneVolumetrics } from "./scene/Scene.js";
export type { HeightFogSettings, ParticipatingMediaVolume, ParticipatingMediaParticleSpec } from "./scene/Scene.js";
export { PhysicalWeatherInput, CLOUD_QUALITY_SPECS } from "./render/environment/PhysicalWeather.js";
export type {
  CloudQuality,
  CloudQualitySpec,
  AuthoredWeatherField,
  PhysicalWeatherSnapshot,
} from "./render/environment/PhysicalWeather.js";
export {
  WEATHER_PRESET_IDS,
  WEATHER_PRESETS,
  WEATHER_AUTO_EXPOSURE_SETTINGS,
  blendWeatherPresets,
} from "./render/environment/WeatherPresets.js";
export type {
  WeatherPresetId,
  PrecipitationType,
  WeatherPresetDefinition,
  WeatherAtmospherePreset,
  WeatherCloudPreset,
  WeatherFogPreset,
  WeatherLightShaftsPreset,
  WeatherWindPreset,
  WeatherPrecipitationPreset,
  WeatherLightningPreset,
} from "./render/environment/WeatherPresets.js";
export { WeatherController, evaluateWeatherAstronomy } from "./render/environment/WeatherController.js";
export {
  PRECIPITATION_QUALITY_SPECS,
  PRECIPITATION_OCCLUSION_SIZE,
  PRECIPITATION_OCCLUSION_BYTES,
  PRECIPITATION_OCCLUSION_PACKED_WORDS,
  PRECIPITATION_OCCLUSION_PACKED_BYTES,
  SURFACE_WEATHER_UNIFORM_BYTES,
  type PrecipitationQuality,
  type PrecipitationQualitySpec,
} from "./shaders/atmosphere/precipitation.js";
export {
  NATIVE_SURFACE_WEATHER_UNIFORM_BINDING,
  NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING,
  nativeSurfaceWeatherLayoutEntries,
} from "./shaders/native/native_surface_weather.js";
export {
  NATIVE_CANOPY_VOLUME_BINDING,
  CANOPY_VOLUME_GRID_DIM,
  CANOPY_VOLUME_VOXELS_PER_LAYER,
  CANOPY_VOLUME_WORDS_PER_LAYER,
  CANOPY_VOLUME_BYTES_PER_LAYER,
  CANOPY_VOLUME_HEADER_WORDS,
  nativeCanopyVolumeLayoutEntries,
  foliagePcgCpu,
  foliageRnd01Cpu,
  foliageWorldSeedCpu,
  foliageInstanceTintCpu,
  packCanopyVoxelPairCpu,
} from "./shaders/foliage/foliage_optics.js";
export { PrecipitationOcclusionPass } from "./render/environment/PrecipitationOcclusionPass.js";
export { PrecipitationPass } from "./render/environment/PrecipitationPass.js";
export {
  LightningDirector,
  evaluateLightningEnvelope,
  generateLightningBoltGeometry,
  LIGHTNING_SPEED_OF_SOUND_MPS,
  LIGHTNING_EXPOSURE_HOLD_TAIL_SECONDS,
  LIGHTNING_MIN_DURATION_SECONDS,
  LIGHTNING_MAX_DURATION_SECONDS,
  LIGHTNING_MAX_BOLT_SEGMENTS,
  LIGHTNING_BOLT_SEGMENT_FLOATS,
  LIGHTNING_BOLT_SEGMENT_BYTES,
  LIGHTNING_BOLT_MAX_BUFFER_BYTES,
  type LightningStrikeType,
  type LightningReturnStrokePeak,
  type LightningEvent,
  type LightningEventListener,
  type LightningTriggerOptions,
  type LightningBoltGeometry,
  type LightningCloudLightState,
  type LightningFrameState,
  type LightningUpdateConfig,
} from "./render/environment/LightningDirector.js";
export {
  LightningBoltPass,
  type LightningBoltStageInput,
  type LightningBoltFrame,
} from "./render/environment/LightningBoltPass.js";
export { LIGHTNING_BOLT_UNIFORM_BYTES } from "./shaders/atmosphere/lightning_bolt.js";
export type {
  WeatherAstronomyConfig,
  WeatherAstronomyOverride,
  WeatherAstronomySnapshot,
  WeatherCoreControls,
  WeatherPhysicalOverrides,
  WeatherSurfaceState,
  WeatherSurfaceTuning,
  WeatherPrecipitationState,
  WeatherLightningState,
  WeatherTransitionSnapshot,
  WeatherStateSnapshot,
} from "./render/environment/WeatherController.js";
export { AnimationChannel } from "./animation/AnimationChannel.js";
export { AnimationClip } from "./animation/AnimationClip.js";
export { Material } from "./material/Material.js";
export { DrawMode, DrawSide, TransparencyMode } from "./material/enums.js";
export { Texture } from "./texture/Texture.js";
export { DataType, TextureImage } from "./texture/Texture.js";
export type { DataTypeName } from "./texture/Texture.js";
export { TextureFlags } from "./texture/TextureFlags.js";
export { SpotLight } from "./light/SpotLight.js";
export { StandardMaterial, type TransparencyOrder } from "./material/StandardMaterial.js";
export { AppearanceMaterialDefinition } from "./material/AppearanceMaterialDefinition.js";
export {
  applyTerrainAppearanceMaterial,
  buildTerrainAppearanceGraph,
  type TerrainAppearanceGraphOptions,
  type TerrainCliffLayer,
  type TerrainDetailLayer
} from "./material/TerrainAppearanceGraph.js";
export { AppearanceGraphBuilder, snapshotAppearanceTexture } from "./material/AppearanceGraph.js";
export type {
  AppearanceGraph,
  AppearanceNode,
  AppearanceRef,
  AppearanceRange,
  AppearanceTextureBinding,
} from "./material/AppearanceGraph.js";
export { load_environment_avif } from "./loaders/load_environment_avif.js";
export { load_environment_map } from "./loaders/load_environment_map.js";
export {
  RENDER_DEBUG_VIEW_OPTIONS,
  RenderDebugView,
  getRenderDebugViewStatus,
  isRenderableRenderDebugView,
} from "./debug/RenderDebugView.js";
export type {
  RenderDebugViewStatus,
  RenderDebugView as RenderDebugViewName,
} from "./debug/RenderDebugView.js";
export type {
  PhysicalLightingDiagnostic,
  EnvironmentSource,
} from "./render/environment/PhysicalEnvironmentState.js";
export type { VsmResourceBudget } from "./render/vsm/VsmCapabilities.js";
export {
  VSM_DEFAULT_SETTINGS,
  type VsmSettings,
  type VsmDebugView,
  type VsmFilterMode,
} from "./render/vsm/VsmSettings.js";
export {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  type ScreenSpaceReflectionsSettings,
  type ScreenSpaceReflectionResolution,
} from "./render/reflections/ScreenSpaceReflectionsSettings.js";
export type { SssrMemorySettings } from "./render/reflections/SssrAbi.js";
export {
  GLOBAL_ILLUMINATION_DEFAULTS,
  GI_SHORT_RANGE_AO_FAR_START_METERS,
  GI_SHORT_RANGE_AO_FAR_END_METERS,
  giEffectiveAoRadiusMeters,
  giEffectiveSssrSettings,
  globalIlluminationSettings,
  type GlobalIlluminationProfile,
  type GlobalIlluminationSettings,
} from "./render/gi/GlobalIlluminationSettings.js";
export {
  GroundCoverSurface,
  GroundCoverLayer,
  MAX_GROUND_COVER_LAYERS,
  MAX_MESH_GROUND_COVER_LAYERS,
  GROUND_COVER_INSTANCE_BYTES,
  DEFAULT_GROUND_COVER_MAX_INSTANCES,
  MAX_GROUND_COVER_INSTANCES,
  buildCoveragePreservingMipChain,
  type GroundCoverSurfaceOptions,
  type GroundCoverLayerOptions,
  type GroundCoverMeshPrototype,
  type CoverageMipLevel,
} from "./render/foliage/GroundCover.js";
export {
  SunShadowPass,
  createDefaultContactShadowSettings,
  type ContactShadowSettings,
  type SunShadowEncodeInputs,
} from "./render/lighting/SunShadowPass.js";
export {
  SharedShadowVolumePass,
  type SharedShadowVolumeEncodeInput,
  type SharedShadowVolumeVsmInputs,
  type SharedShadowVolumeCloudInputs,
} from "./render/lighting/SharedShadowVolumePass.js";
export {
  SolidGlassRefractionPass,
  type SolidGlassRefractionEncodeInput,
  type SolidGlassFogInputs,
  type SolidGlassSharedShadowInputs,
} from "./render/lighting/SolidGlassRefractionPass.js";
export {
  RefractiveCausticsPass,
  type RefractiveCausticsEncodeInput,
  type RefractiveCasterWorldBounds,
} from "./render/lighting/RefractiveCausticsPass.js";
export {
  LOCAL_EXPOSURE_GRID_X,
  LOCAL_EXPOSURE_GRID_Y,
  LOCAL_EXPOSURE_GRID_Z,
  LOCAL_EXPOSURE_LOG_MIN,
  LOCAL_EXPOSURE_LOG_SPAN,
  LocalExposurePass,
} from "./render/post/LocalExposurePass.js";
export {
  DOF_TILE_SIZE_HALF,
  DiaphragmDofPass,
  computeSignedCocPx,
  mapDiskToDiaphragmPolygon,
} from "./render/post/DiaphragmDofPass.js";
export type {
  DiaphragmDofDynamicBindings,
  DiaphragmDofGraphInputs,
} from "./render/post/DiaphragmDofPass.js";
export {
  MOTION_BLUR_SOFT_Z_EXTENT_M,
  MOTION_BLUR_TILE_SIZE,
  MotionBlurPass,
  computeShutterVelocityPx,
  mcGuireCone,
  mcGuireCylinder,
  mcGuireSoftDepthCompare,
} from "./render/post/MotionBlurPass.js";
export type {
  MotionBlurDynamicBindings,
  MotionBlurGraphInputs,
} from "./render/post/MotionBlurPass.js";
export type { CookedModelImpostorBinding } from "./loaders/loadAssetRelease.js";
