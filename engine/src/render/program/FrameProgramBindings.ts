import { ambientOcclusionConsumer } from "../ao/AmbientOcclusionSettings.js";
import type { GiRendererFrame } from "../gi/GiRenderer.js";
import type { StartupOpticalReceipt } from "./StartupOpticalReceipt.js";
import type { PrevLitHistory } from "../PrevLitHistory.js";
import type { ScreenSpaceReflectionsSettings } from "../reflections/ScreenSpaceReflectionsSettings.js";
import type { HybridReflectionsRuntime } from "../reflections/HybridReflectionsRuntime.js";
import type { FinalPixelLightingFrame } from "../lighting/FinalPixelLightingPublication.js";
import type { PerspectiveCamera } from "../../camera/PerspectiveCamera.js";
import type { GPUTextureContext } from "../../gpu/GPUTextureContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { HierarchicalZBuffer } from "../HierarchicalZBuffer.js";
import type { GPUViewContext } from "../ViewContext.js";
import type { PackedVisibilityJob } from "../features/VisibilityFeature.js";
import type { NativeTaaRuntime } from "../temporal/NativeTaaRuntime.js";
import type { NativeTemporalSeed } from "../temporal/NativeTemporalSeed.js";
import type { GpuRadiometryPass } from "../temporal/GpuRadiometryPass.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { PreExposureContract } from "../RadiometryContract.js";
import { frameTemporalPolicy, type FrameProgram } from "./FrameProgram.js";
import type { LocalLightWorkFrame } from "../lighting/LocalLightWorkGenerator.js";
import type { VsmResources } from "../vsm/VsmResources.js";
import type { VsmDirectionalFrameConstants } from "../vsm/VsmReceiverDemandPass.js";
import type { VsmGenerationState } from "../vsm/VsmGeneration.js";
import type { AmbientOcclusionSettings } from "../ao/AmbientOcclusionSettings.js";
import type { VirtualTextureResidency } from "../../gpu/VirtualTextureResidency.js";

/** Only physical, frame-local objects belong here; none enter the topology key. */
export type SceneFrameBindings = Readonly<{
  kind: "scene";
  /** Allocated only until actual first complete optical frame is committed. */
  startupOpticalReceipt?: StartupOpticalReceipt;
  /** Exact first presentation remains the startup eligibility witness. Warm
   * explicitly provisional products are evaluated by their actual quality. */
  startupOpticalQualificationRequired?: boolean;
  /** Actual nonempty strict GPU product already completed in this session;
   * unrelated pending domains do not force ordinary current work to stay exact. */
  startupOrdinaryOpticalDomains?:Readonly<{reflection:boolean;glass:boolean}>;
  /** The only `indirect-diffuse` producer (scheme S GI) of this View. */
  gi?: GiRendererFrame | null;
  /** Shared half-res previous-frame lit HDR + depth history consumed by GI & Reflections. */
  prevLit?: PrevLitHistory | null;
  virtualTextures?: VirtualTextureResidency | null;
  deviceEpoch: number;
  diagnosticsCounterBuffer?: GPUBuffer;
  frameIndex: number;
  cameraRevision: number;
  sceneRevision: number;
  instanceRevision: number;
  job: PackedVisibilityJob;
  camera: PerspectiveCamera;
  view: GPUViewContext;
  hzb: HierarchicalZBuffer;
  depth: GPUTextureContext;
  previousDepth?: GPUTextureContext;
  swapchain: GPUTextureView;
  runtime: GpuRenderWorldRuntime;
  preExposure: PreExposureContract;
  ambientOcclusion: Readonly<AmbientOcclusionSettings>;
  /** Full user XeGTAO radius (metres) restored beyond GI far handoff when Short-Range AO is active. */
  ambientOcclusionFarRadiusMeters?: number;
  screenSpaceReflections: Readonly<ScreenSpaceReflectionsSettings>;
  reflections: HybridReflectionsRuntime | null;
  secondaryTransport?:import("../gi/SecondaryTransport.js").SecondaryTransport;
  secondaryMediumBounds?:import("../gi/SecondaryMediumBounds.js").SecondaryMediumBounds;
  /** A ready OFF deferred sibling consumes this exact still-live material publication, not old SSSR. */
  reflectionOffPublication?: object;
  reflectionReset: boolean;
  reflectionDebugLobe: 0 | 1;
  nativeTaa: NativeTaaRuntime;
  temporalSeed: NativeTemporalSeed;
  /** Successful submissions for this View, independent of other View renders. */
  aoSampleIndex: number;
  radiometry: GpuRadiometryPass;
  /** Visible authored HDR background controls; independent from material IBL. */
  authoredBackground: Readonly<{
    source: import("../environment/PhysicalEnvironmentState.js").EnvironmentSource;
    exposure: number;
    blur: number;
    timeSeconds?: number;
  }>;
  displayToneMapping?: import("../post/PostProcessSettings.js").ToneMappingMode;
  postProcess?: Readonly<import("../post/PostProcessSettings.js").PostProcessSettings>;
  postProcessFrameIndex?: number;
  /** View sample index (`state.frameCount` prior to commit) for G-6 `present.input` capture tap staleness check. */
  presentCaptureFrameIndex?: number;
  postProcessActualFps?: number;
  displayExposure?: number;
  lightingEnvironmentRevision: number;
  /** GPU light collection publication revision; independent from sky/IBL revision. */
  lightingLightRevision: number;
  /** Light topology revision (changes only on light add/remove/role switch; preserves ReSTIR history on intensity/position edits). */
  lightingTopologyRevision?: number;
  /** Wave 5.1 272 B AmbientFillUniform buffer containing folded macro bounce RectAreaLights. */
  ambientFillUniform?: GPUBuffer;
  /** Reset ReSTIR DI temporal reservoirs on camera cut / history invalidation. */
  restirReset?: boolean;
  /** Current frame sub-pixel jitter in internal pixels (used for < 1.00x Separate Translucency composite). */
  frameJitter?: readonly [number, number];
  /** Unjittered projection * view (column-major mat4x4f) for 1.00x Post-TSR Separate Translucency alignment. */
  unjitteredViewProj?: Float32Array<ArrayBuffer>;
  localLightWork: LocalLightWorkFrame | null;
  finalPixelLighting: FinalPixelLightingFrame | null;
  localLightCounters: GPUBuffer;
  lightingSunRevision: number;
  environment: PhysicalEnvironmentView | null;
  fog?: import("../environment/FogView.js").FogFrame | null;
  fogOwner?: import("../environment/FogView.js").FogView;
  sharedShadowVolumeOwner?: import("../lighting/SharedShadowVolumePass.js").SharedShadowVolumePass;
  worldQuery?: import("../WorldSceneQuery.js").WorldSceneQuerySnapshot | null;
  /** Actual source-shadow demand of a published lit forward receiver, independent of GI. */
  forwardShadowDemand?: boolean;
  /** Intentional renderer visibility policy, not the readiness of any VSM/query. */
  forwardVisibilityEnabled?: boolean;
  solidGlassRefractionOwner?: import("../lighting/SolidGlassRefractionPass.js").SolidGlassRefractionPass;
  causticWorldBudgetBytes?:()=>number;
  unsupportedWorldCausticCasterCount?:number;
  refractiveCausticsOwner?: import("../lighting/RefractiveCausticsPass.js").RefractiveCausticsPass;
  refractiveCasterBounds?: import("../lighting/RefractiveCausticsPass.js").RefractiveCasterWorldBounds | null;
  refractiveCasters?: readonly import("../lighting/RefractiveCausticsPass.js").RefractiveCasterWorldBounds[];
  preCulledCausticCasterCount?: number;
  preCulledCausticEmitterCount?: number;
  hasVisibleRefractiveSurface?: boolean;
  maxVisibleRefractiveTilesHint?: number;
  multiSlabRefractiveColsMask?: number;
  hasMultipleRefractives?: boolean;
  refractivePunctualLights?: readonly import("../../shaders/lighting/solid_glass_refraction.js").SolidGlassPunctualLightInput[];
  refractiveRectLights?:readonly import("../lighting/RefractiveCausticsPass.js").CausticRectLightInput[];
  transparentCasterBounds?: import("../lighting/SunShadowPass.js").TransparentShadowCasterBounds | null;
  /** True when at least one active shadowed local light's range overlaps transparentCasterBounds. */
  localLightsOverlapTransparentCasters?: boolean;
  /** Actual independent source closure + source-local cast-shadow demand (irrespective of a VSM slot). */
  independentSourceShadowsRequired?: boolean;
  /** Actual active authored emitter cast-shadow demand, independent of surface closure and VSM slots. */
  authoredSourceShadowsRequired?: boolean;
  /** True when at least one rigid scene instance moved on this frame. */
  hasMovingInstances?: boolean;
  /** World-space union AABB (old + new) of moving instances on this frame for localized shadow-cone updates. */
  movingCasterBounds?: import("../lighting/SunShadowPass.js").MovingShadowCasterBounds | null;
  /** Conservative upper bound (meters) on distance from camera to any frustum-visible receiver AABB. */
  maxVisibleReceiverDistM?: number;
  /** True when GPU auto-exposure is active (pre-exposure buffer can vary frame-to-frame). */
  autoExposureEnabled?: boolean;
  precipitationOcclusion?: import("../environment/PrecipitationOcclusionPass.js").PrecipitationOcclusionFrame | null;
  precipitationOcclusionOwner?: import("../environment/PrecipitationOcclusionPass.js").PrecipitationOcclusionPass;
  precipitation?: import("../environment/PrecipitationPass.js").PrecipitationFrame | null;
  precipitationOwner?: import("../environment/PrecipitationPass.js").PrecipitationPass;
  lightningBolt?: import("../environment/LightningBoltPass.js").LightningBoltFrame | null;
  lightningBoltOwner?: import("../environment/LightningBoltPass.js").LightningBoltPass;
  environmentSnapshot?: Omit<import("../environment/PhysicalEnvironmentState.js").PhysicalEnvironmentSnapshot, "generation">;
  clouds?: import("../environment/CloudView.js").CloudView;
  /** Persistent VSM owner; null is valid for the explicit shadow-disabled profile. */
  vsm: VsmResources | null;
  /** Frame-local directional light/clipmap constants published by the environment owner. */
  vsmFrame: VsmDirectionalFrameConstants | null;
  /** CPU lifecycle facts consumed by the graph-local VSM invalidation pass. */
  vsmGeneration: VsmGenerationState;
  /** M4 foliage WPO distance cutoff and static/dynamic page caching state. */
  vsmWpo?: import("../../shaders/vsm/vsm_foliage_wpo.js").VsmFoliageWpoFrame;
  localVsm?: import("../vsm/LocalVsmDirector.js").LocalVsmFramePlan | null;
  localVsmOwner?: import("../vsm/LocalVsmPass.js").LocalVsmPass;
  localVsmCamera?: Readonly<{
    inverseViewProjection: ArrayLike<number>;
    position: readonly [number, number, number];
    tanHalfFovY: number;
  }>;
  vsmFirstView: boolean;
  vsmAccumulateViews: boolean;
  finalizeVirtualTexture: boolean;
}>;

export type EmptyFrameBindings = Readonly<{
  kind: "empty";
  deviceEpoch: number;
  swapchain: GPUTextureView;
}>;

export type FrameProgramBindings = SceneFrameBindings | EmptyFrameBindings;

/** Check structural assumptions before a cached graph starts encoding GPU work. */
export function assertFrameProgramBindings(plan: FrameProgram, bindings: FrameProgramBindings): void {
  const request = plan.request;
  if (request.kind !== bindings.kind) {
    throw new Error("Frame Program binding kind changed");
  }
  if (request.capabilityProfile !== String(bindings.deviceEpoch)) {
    throw new Error("Frame Program device epoch changed");
  }
  if (request.kind === "empty" || bindings.kind === "empty") {
    return;
  }
  if ((request.virtualTextureBanks ?? 0) !== (bindings.virtualTextures?.resources.length ?? 0)) {
    throw new Error("Frame Program virtual texture physical union changed");
  }
  if ((request.globalIllumination !== undefined) !== (bindings.gi != null)) {
    throw new Error("FrameProgram GI producer and consumer are not atomically ready");
  }
  if(Boolean(request.fogDirectionalIncident)!==Boolean(bindings.fog?.directionalIncident&&bindings.fog.incidentBuffer)){
    throw new Error("FrameProgram current fog direction incident profile changed");
  }
  if (
    (request.hasOit && !bindings.runtime.nativeMaterials?.hasOit) ||
    (request.hasSeparateTranslucency && !bindings.runtime.nativeMaterials?.hasSeparateTranslucency) ||
    (request.hasRefractiveTransmission && !bindings.runtime.nativeMaterials?.hasRefractiveTransmission) ||
    (!!request.hasTransparency && !(bindings.runtime.nativeMaterials?.hasTransparency ?? false))
  ) {
    throw new Error("Frame Program transparency publication changed");
  }
  if (request.hasOpaqueLit !== undefined && request.hasOpaqueLit !== bindings.runtime.nativeMaterials?.hasOpaqueLit) {
    throw new Error("Frame Program opaque directional consumer publication changed");
  }
  const reflections = bindings.screenSpaceReflections;
  const reflectionProfile =
    reflections.enabled && reflections.strength > 0 && request.hasLit && request.activeSets.length > 0
      ? (bindings.runtime.nativeMaterials?.reflectionProfile ?? "off")
      : "off";
  const qualifiedReflectionOff = reflectionProfile === "off" && request.reflectionProfile === "off" &&
    !reflections.enabled && bindings.reflections === null && bindings.reflectionOffPublication !== undefined &&
    bindings.reflectionOffPublication === bindings.runtime.nativeMaterials?.publication;
  if (
    request.reflectionProfile !== reflectionProfile ||
    (reflectionProfile !== "off" &&
      (request.reflectionResolution ?? "low-rate") !== reflections.reflectionResolution) ||
    (reflectionProfile === "base" && (request.reflectionDebugLobe ?? 0) !== bindings.reflectionDebugLobe) ||
    (!qualifiedReflectionOff && bindings.runtime.nativeMaterials?.reflectionProfile !== reflectionProfile) ||
    (reflectionProfile !== "off" && bindings.reflections === null)
  ) {
    throw new Error("Frame Program reflection profile is not atomically ready");
  }
  const ao = bindings.ambientOcclusion;
  const aoProfile =
    ao.enabled &&
    ao.strength > 0 &&
    (bindings.runtime.nativeMaterials?.hasOpaqueLit ?? request.hasLit) &&
    request.activeSets.length > 0
      ? ao.mode
      : "off";
  if (
    bindings.runtime.nativeMaterials?.ambientOcclusionProfile !== ambientOcclusionConsumer(ao) ||
    request.aoProfile !== aoProfile
  ) {
    throw new Error("Frame Program AO settings no longer match its structural profile");
  }
  if (plan.directLighting !== (bindings.localLightWork !== null)) {
    throw new Error("Frame Program LocalLightWork publication is missing or unexpected");
  }
  if (plan.directLighting !== (bindings.finalPixelLighting !== null)) {
    throw new Error("Frame Program final lighting publication is missing or unexpected");
  }
  if (bindings.finalPixelLighting && bindings.localLightWork) {
    const lookup = bindings.localLightWork.lookupBinding;
    const lighting = bindings.finalPixelLighting;
    if (
      lookup.buffer !== lighting.buffer ||
      lookup.offset !== lighting.plan.lookupOffset ||
      lookup.size !== lighting.plan.lookupBytes
    ) {
      throw new Error("Frame Program local producer does not write the final lighting segment");
    }
  }
  if (bindings.localLightWork !== null) {
    const local = bindings.localLightWork.request;
    if (
      local.frameIndex !== bindings.frameIndex ||
      local.deviceEpoch !== bindings.deviceEpoch ||
      local.publication.buffer !== bindings.view.environment.lights.buffer_data ||
      local.publication.revision !== bindings.lightingLightRevision ||
      local.view.width !== request.internalWidth ||
      local.view.height !== request.internalHeight
    ) {
      throw new Error("Frame Program LocalLightWork context is stale");
    }
  }
  if (
    bindings.depth.width !== request.internalWidth ||
    bindings.depth.height !== request.internalHeight ||
    bindings.depth.format !== "depth32float"
  ) {
    throw new Error("Frame Program depth descriptor changed");
  }
  if (plan.buildHzb) {
    const width = Math.max(1, request.internalWidth >>> 1);
    const height = Math.max(1, request.internalHeight >>> 1);
    const current = bindings.hzb.getCurrentTexture();
    if (
      bindings.hzb.width !== width ||
      bindings.hzb.height !== height ||
      current.width !== width ||
      current.height !== height ||
      current.format !== "rg32float"
    ) {
      throw new Error("Frame Program current HZB descriptor changed");
    }
    if (request.previousHzb) {
      const previous = bindings.hzb.getPreviousTexture();
      if (
        previous.width !== width ||
        previous.height !== height ||
        previous.format !== "rg32float" ||
        previous === current
      ) {
        throw new Error("Frame Program previous HZB descriptor changed or aliases current");
      }
    }
  }
  if (
    bindings.job.runtime !== bindings.runtime ||
    bindings.job.width !== request.internalWidth ||
    bindings.job.height !== request.internalHeight
  ) {
    throw new Error("Frame Program scene publication or render domain changed");
  }
  if (
    bindings.view.camera.camera !== bindings.camera ||
    bindings.view.hierarchical_z_buffer !== bindings.hzb ||
    bindings.view.width !== request.internalWidth ||
    bindings.view.height !== request.internalHeight
  ) {
    throw new Error("Frame Program View publication or render domain changed");
  }
  if ((bindings.job.virtualGeometry ?? null) !== bindings.runtime.virtualGeometry) {
    throw new Error("Frame Program virtual Product publication changed");
  }
  if (
    !bindings.job.scene.instances ||
    !bindings.job.assets.sparseShading.assetMetadataHeap ||
    !bindings.job.assets.sparseShading.vertexPayloadHeap ||
    !bindings.runtime.materialResources.materialRecords ||
    !bindings.runtime.materialResources.textureRouteRecords ||
    !bindings.runtime.counterSink ||
    !bindings.view.gpu_camera_state.buffer ||
    !bindings.view.gpu_previous_camera_state.buffer
  ) {
    throw new Error("Frame Program Scene/View publication is incomplete");
  }
  if (
    (bindings.runtime.virtualGeometry !== null) !== request.virtualGeometry ||
    (bindings.runtime.virtualGeometry?.banks.length ?? 0) !== request.virtualBankCount
  ) {
    throw new Error("Frame Program virtual geometry layout changed");
  }
  if (
    bindings.runtime.virtualGeometry !== null &&
    (!bindings.runtime.virtualGeometry.metadata ||
      bindings.runtime.virtualGeometry.banks.some((bank) => !bank))
  ) {
    throw new Error("Frame Program virtual geometry bank publication is incomplete");
  }
  if (
    bindings.job.prepared.currentHzbLateRecheck !== request.currentHzbLateRecheck ||
    !bindings.job.prepared.execution
  ) {
    throw new Error("Frame Program visibility shape changed");
  }
  const summary = bindings.runtime.activeShadingSummary;
  const activeSets = Array.from(summary.standardSetRefCounts, (_, setId) => setId).filter(
    (setId) => summary.standardSetRefCounts[setId]! + summary.coatedSetRefCounts[setId]! > 0,
  );
  if (bindings.runtime.nativeMaterials === null) {
    throw new Error("Frame Program requires a native material publication");
  }
  const hasLit = bindings.runtime.nativeMaterials.hasLit;
  if (
    activeSets.length !== request.activeSets.length ||
    activeSets.some((id, index) => id !== request.activeSets[index]) ||
    hasLit !== request.hasLit
  ) {
    throw new Error("Frame Program material set or lighting shape changed");
  }
  let textureBankMask = 0;
  for (const setId of activeSets) {
    const bindingSet = bindings.runtime.materialResources.bindingSets.find((set) => set.id === setId);
    if (!bindingSet) {
      throw new Error(`Frame Program texture set ${setId} is not resident`);
    }
    textureBankMask |= bindingSet.textureBankMask;
    for (let bank = 0; bank < bindingSet.textureBanks.length; bank++) {
      if (!bindingSet.textureBanks[bank] || bindingSet.bankDescriptors[bank]?.bindingSlot !== bank) {
        throw new Error(`Frame Program texture bank ${setId}:${bank} publication is incomplete`);
      }
    }
  }
  if ((textureBankMask || 1) !== (request.textureBankMask ?? 0xffff)) {
    throw new Error("Frame Program texture bank layout changed");
  }
  if ((bindings.environment !== null) !== request.physicalEnvironment) {
    throw new Error("Frame Program environment profile changed");
  }
  if (request.hasLit && !request.bootstrapShading && request.environmentSource === "physical" && !bindings.environment?.ibl) {
    throw new Error("Physical sky requires an explicit per-View IBL selection");
  }
  if (bindings.authoredBackground?.source !== request.environmentSource) {
    throw new Error("Frame Program background/IBL source mismatch");
  }
  const shadowProfile = request.shadowProfile ?? "off";
  if (shadowProfile !== "off" && shadowProfile !== "shadow-disabled" && bindings.vsm === null) {
    throw new Error("Frame Program VSM profile requires a persistent VSM owner");
  }
  if (
    bindings.vsm !== null &&
    shadowProfile !== "off" &&
    shadowProfile !== "shadow-disabled" &&
    bindings.vsm.profile !== shadowProfile
  ) {
    throw new Error("Frame Program VSM capability profile changed");
  }
  if (shadowProfile !== "off" && shadowProfile !== "shadow-disabled" && bindings.vsmFrame === null) {
    throw new Error("Frame Program VSM profile requires directional clipmap constants");
  }
  if (
    plan.products.includes("shadow-geometry-work") &&
    (!bindings.job.shadowFrame || !bindings.job.prepared.shadowGeometry)
  ) {
    throw new Error("Frame Program requires independent light-view Geometry publication");
  }
  if (
    bindings.vsmGeneration.deviceEpoch !== bindings.deviceEpoch ||
    (bindings.vsmFrame !== null &&
      (bindings.vsmFrame.generation !== bindings.vsmGeneration.generation ||
        bindings.vsmFrame.projectionEpoch !== bindings.vsmGeneration.projectionEpoch ||
        bindings.vsmFrame.namespace !== bindings.vsm?.namespace))
  ) {
    throw new Error("Frame Program VSM generation facts are stale");
  }
  if (bindings.environment !== null) {
    if (bindings.environment.parameters.size < 208) {
      throw new Error("Frame Program environment parameter descriptor changed");
    }
    const views = bindings.environment.luts.views;
    if (!views.transmittance || !views.multiScattering || !views.worldSkyView || !views.irradiance) {
      throw new Error("Frame Program environment LUT publication is incomplete");
    }
  }
  const temporalPolicy = frameTemporalPolicy(request);
  if (temporalPolicy === "native" || temporalPolicy === "upscale") {
    bindings.nativeTaa.assertPreparedFrame(
      request.internalWidth,
      request.internalHeight,
      request.outputWidth,
      request.outputHeight,
    );
  }
  bindings.temporalSeed.assertPreparedFrame(request.internalWidth, request.internalHeight);
  if (request.precipitationOcclusion && (!bindings.precipitationOcclusion || !bindings.precipitationOcclusionOwner)) {
    throw new Error("Frame Program precipitation occlusion producer is missing");
  }
  if (request.precipitation && (!bindings.precipitation || !bindings.precipitationOwner)) {
    throw new Error("Frame Program precipitation producer is missing");
  }
  if (request.lightningBolt && (!bindings.lightningBolt || !bindings.lightningBoltOwner)) {
    throw new Error("Frame Program lightning bolt producer is missing");
  }
}
