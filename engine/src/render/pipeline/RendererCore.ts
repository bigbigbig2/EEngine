import { CLOUD_VIEW_DIVISOR_DEFAULT } from "../environment/PhysicalWeather.js";
import { resolveAtmosphereOpticalProfile } from "../environment/PhysicalEnvironmentState.js";
import { lowerZeroGeometryEnvironment } from "../program/ZeroGeometryEnvironment.js";
import { AO_PROFILES, ambientOcclusionConsumer } from "../ao/AmbientOcclusionSettings.js";
import { RendererDevToolsPort } from "../../devtools/RendererDevToolsPort.js";
import { captureAmortizationOff, captureOverrideRevision, captureSceneFieldCandidate } from "../../devtools/CaptureOverrides.js";
import { abortCaptureTaps, commitCaptureTaps } from "../../devtools/CaptureTaps.js";
import {
  notifyAgentBridgeFrame,
  shouldAutoAttachAgentBridge
} from "../../devtools/AgentBridge.js";
import {secondaryDirectEnvironmentDemand} from "../gi/SecondaryTransport.js";
import {packRectAreaLightRecord,packPointLightRecord,packSpotLightRecord,LIGHT_FLAG_TWO_SIDED,LIGHT_FLAG_AUTHORED_DIRECTIONAL,LIGHT_FLAG_SOURCE_SHADOW} from "../../gpu/LightDatabase.js";
import { GiRenderer, type GiRendererFrame } from "../gi/GiRenderer.js";
import {
  GI_LEASE_MAX_BYTES_PERFORMANCE,
  GI_LEASE_MAX_BYTES_QUALITY,
  estimateProductsFitGiInlineCache
} from "../gi/GiSceneLease.js";
import {
  GLOBAL_ILLUMINATION_DEFAULTS,
  giEffectiveAoRadiusMeters,
  giEffectiveSssrSettings,
  globalIlluminationSettings,
  type GlobalIlluminationSettings
} from "../gi/GlobalIlluminationSettings.js";
import { resolveExposureSettings, type ExposureSettings } from "../temporal/ExposureSettings.js";
import { HybridReflectionsRuntime } from "../reflections/HybridReflectionsRuntime.js";
import { SceneRefinement } from "../SceneRefinement.js";
import {
  activeGeometryBankCount,
  GeometryProductBytePool,
  registerGeometryBankCount
} from "../../gpu/GeometryProductBytePool.js";
import { selectGeometryProductResidencyProfileV1 } from "../../gpu/GeometryProductResidencyProfile.js";
import { GpuModelResidency } from "../../gpu/GpuModelResidency.js";
import { ScenePublication, ScenePublicationSupersededError } from "../../gpu/ScenePublication.js";
import type { SceneAdmissionEvidence, SceneViewAdmission } from "../../gpu/SceneViewAdmission.js";
import { StartupViewAdmission } from "../StartupViewAdmission.js";
import type {
  AssetReleaseScene,
  CookedModelImpostorBinding,
  ProgressiveReleaseAttachment
} from "../../loaders/loadAssetRelease.js";

import {
  SssrDebug,
  isSssrDebug,
  sssrDebugPipeline,
  sssrDiagnosticMode,
  sssrSignalCaptureMode
} from "../reflections/SssrDebug.js";
import { isSssrProfile, resolveReflectionCapacity, resolveSssrMemorySettings, type SssrMemorySettings, type SssrProfile } from "../reflections/SssrAbi.js";
import {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  resolveScreenSpaceReflectionsSettings,
  screenSpaceReflectionsHistoryKey,
  type ScreenSpaceReflectionResolution,
  type ScreenSpaceReflectionsSettings
} from "../reflections/ScreenSpaceReflectionsSettings.js";
import { VsmDepthBoundsPass } from "../vsm/VsmDepthBoundsPass.js";
import { ChangeSignal } from "../../core/Signal.js";
import { Vec2 } from "../../core/math/Vec2.js";
import { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { GPUDatabase } from "../../gpu/GPUDatabase.js";
import { captureWebGpuCapabilityRecord } from "../../gpu/WebGpuCapabilityRecord.js";
import { planWebGpuDevice } from "../../gpu/WebGpuDevicePlan.js";
import { resolveVramGovernorOptions } from "../../gpu/GpuVramGovernor.js";
import { virtualTextureSettings } from "../../gpu/VirtualTextureAbi.js";
import { GPUSceneEnvironmentManager } from "../../gpu/GPUSceneEnvironmentManager.js";
import type { CompiledFrameGraph } from "../../framegraph/FrameGraph.js";
import { summarizeFrameGraphResources } from "../../framegraph/FrameResourceSummary.js";
import { CompiledFrameGraphCache } from "../../framegraph/CompiledFrameGraphCache.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { FrameCoordinator, type FrameAdmissionProfile } from "../FrameCoordinator.js";
import { ViewManager } from "../ViewManager.js";
import { View, type ViewOptions } from "../View.js";
import { ViewRenderState, type ReadyHotToggleSnapshot } from "../ViewRenderState.js";
import { internalQuadraticSmooth, internalAuthoredDirectionalEmitter, assertInternalLightRadiometryReady } from "../../light/InternalLightRadiometry.js";
import { ViewOutputPass } from "../ViewOutputPass.js";
import { WorldRenderState } from "../WorldRenderState.js";
import type { VsmGenerationState } from "../vsm/VsmGeneration.js";
import type { VsmDirectionalFrameConstants } from "../vsm/VsmProjection.js";
import type { FrameEncoding } from "../FrameCoordinator.js";
import { VisibilityFeature, type PackedVisibilityJob } from "../features/VisibilityFeature.js";
import { peekTransparentDemandContext } from "../ViewGeometryExecution.js";
import { isWindSnapshotActive } from "../foliage/WindState.js";
import {
  resolveVsmWpoOriginCpu,
  VSM_WPO_FADE_RATIO,
  type VsmFoliageWpoFrame
} from "../../shaders/vsm/vsm_foliage_wpo.js";
import { SurfacePresentPass } from "../surface/SurfacePresentPass.js";
import { NativeExecutionBins, planNativeExecutionBins } from "../surface/NativeExecutionBins.js";
import { prepareAuthoredEnvironmentPipelines } from "../../gpu/GpuAuthoredEnvironment.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { VsmGeometryRasterMode } from "../vsm/VsmGeometryRaster.js";
import { localLightPublication, type LocalLightWorkFrame } from "../lighting/LocalLightWorkGenerator.js";
import { EnvironmentResolvePass } from "../passes/EnvironmentResolvePass.js";
import { OctahedralImpostorPass } from "../foliage/OctahedralImpostorPass.js";
import { GroundCoverPass } from "../foliage/GroundCoverPass.js";
import { SunShadowPass } from "../lighting/SunShadowPass.js";
import {
  hasActiveWorldSceneQueryConsumer,
  WorldSceneQuery,
  type WorldSceneQueryDemand,
  type WorldSceneQuerySnapshot
} from "../WorldSceneQuery.js";
import { LocalExposurePass } from "../post/LocalExposurePass.js";
import { DiaphragmDofPass } from "../post/DiaphragmDofPass.js";
import { MotionBlurPass } from "../post/MotionBlurPass.js";
import { FINAL_PIXEL_CONTACT_SHADOW_UNUSED } from "../../gpu/FinalPixelAbi.js";
import type { DirectionalLight } from "../../light/DirectionalLight.js";
import {
  bakeOctahedralImpostor,
  readbackOctahedralImpostorMip0,
  uploadPrebakedOctahedralImpostors,
  type BakeOctahedralImpostorOptions,
  type ImpostorBakeSubmesh,
  type OctahedralImpostorMip0Readback,
  type PrebakedOctahedralImpostorBundle,
  type UploadPrebakedOctahedralImpostorsOptions
} from "../foliage/OctahedralImpostorBaker.js";
import type { OctahedralImpostorHandle } from "../foliage/OctahedralImpostorAtlas.js";
import type { Geometry } from "../../geometry/Geometry.js";
import type { Mesh } from "../../scene/Mesh.js";
import { FrameProgramCache, frameUsesDeferredGBuffer, type FrameProgram } from "../program/FrameProgram.js";
import { StartupOpticalReceipt, StartupOpticalDomainProgress, canCompleteStartupOptical, type OpticalFrameVerdict, type OpticalDomain } from "../program/StartupOpticalReceipt.js";
import { prepareStartupGeometryQualification } from "../program/StartupGeometryQualification.js";
import { assertFrameProgramBindings, type SceneFrameBindings } from "../program/FrameProgramBindings.js";
import { lowerFrameProgram, type FrameProgramOwners } from "../program/FrameProgramLowering.js";
import { RendererInstrumentation, RendererMetric } from "../../devtools/RendererInstrumentation.js";
import { VisibilityCounterPass } from "../passes/VisibilityCounterPass.js";
import type { FrameHandle } from "../../devtools/FrameIdentity.js";
import type { AsyncSampleTicket } from "../../devtools/FrameStore.js";
import type { CapturedConfiguration } from "../../devtools/CaptureSchema.js";
import {
  frameTemporalPolicy,
  frameUsesInlineTemporalClassification
} from "../program/FrameProgram.js";
import {
  BloomPass,
  DEFAULT_LENS_FLARE_SETTINGS,
  normalizeLensFlareSettings,
  type LensFlareSettings
} from "../passes/BloomPass.js";
import { RenderDebugViewPass } from "../passes/RenderDebugViewPass.js";
import {
  isNativeSurfaceOverlay,
  isNativeSurfaceRgbDebugMode,
  nativeSurfaceDebugMode
} from "../../debug/NativeSurfaceDebug.js";
import {
  RenderDebugView as RenderDebugViewValue,
  type RenderDebugView
} from "../../debug/RenderDebugView.js";
import {
  captureGpuAdapterIdentity,
  captureWebGpuLimits,
  type BenchmarkAdapterIdentity
} from "../../debug/EnvironmentManifest.js";
import { HierarchicalZBuffer } from "../HierarchicalZBuffer.js";
import type { PerspectiveCamera } from "../../camera/PerspectiveCamera.js";
import {fogUsesRgbExtinction,fogUsesDirectionalIncident,type FogView} from "../environment/FogView.js";
import type { CloudView } from "../environment/CloudView.js";
import type { AtmosphereView } from "../environment/AtmosphereView.js";
import type { GeometryHierarchyView } from "../../geometry/GeometryHierarchy.js";
import type { Scene } from "../../scene/Scene.js";
import type {
  GpuRenderWorldEvidence,
  GpuRenderWorldHandle,
  GpuRenderWorldRuntime
} from "../../gpu/GpuRenderWorld.js";
import {currentSecondaryMediumBounds} from "../gi/SecondaryMediumBounds.js";
import { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { StandardMaterial } from "../../material/StandardMaterial.js";
import {
  DEFAULT_RENDERER_CONFIG,
  computeSmoothMotionSseScale,
  mergeRendererConfig,
  resolveRenderQualityPreset,
  resolveRendererGeometryProductsConfig,
  validateRendererConfig,
  type RenderQuality,
  type RenderQualityPreset,
  type RendererConfig
} from "../RendererConfig.js";
import {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  ambientOcclusionContentKey,
  resolveAmbientOcclusionSettings,
  type AmbientOcclusionSettings
} from "../ao/AmbientOcclusionSettings.js";
import { prepareMaterialTextureProducts } from "../../assets/PcMaterialTextures.js";
import { cookedAssetPreparation } from "../../assets/codec/CookedAssetPreparation.js";
import { compileCanonicalMaterial, materialCoverageMode } from "../../material/CanonicalMaterial.js";
import type { GraphicsMemoryEvidence, GraphicsOwnerCreationEvidence } from "../../gpu/GraphicsContext.js";
import {
  DEFAULT_CLEAR_SKY_PROBE_HORIZONTAL_STEP_METERS,
  DEFAULT_CLEAR_SKY_PROBE_VERTICAL_STEP_METERS,
  PhysicalEnvironmentRuntime,
  type PhysicalEnvironmentView,
  validateClearSkyProbeSpacingMeters
} from "../environment/PhysicalEnvironmentRuntime.js";
import { physicalGroundSunIrradiance } from "../environment/PhysicalEnvironmentState.js";
import { type PreExposureContract } from "../RadiometryContract.js";
import {
  negotiateVsmCapabilities,
  type VsmCapabilities,
  type VsmResourceBudget
} from "../vsm/VsmCapabilities.js";
import { VsmResources, type VsmDiagnostics } from "../vsm/VsmResources.js";
import { buildVsmDirectionalFrameConstants, VsmReceiverDemandPass } from "../vsm/VsmReceiverDemandPass.js";
import { VSM_DEFAULT_SETTINGS, resolveVsmSettings, type VsmSettings } from "../vsm/VsmSettings.js";
import { VsmAllocatePagesPass } from "../vsm/VsmAllocatePagesPass.js";
import { VsmAtlasRasterPass } from "../vsm/VsmAtlasRasterPass.js";
import { LocalVsmDirector, type LocalVsmFramePlan } from "../vsm/LocalVsmDirector.js";
import { LocalVsmPass } from "../vsm/LocalVsmPass.js";
import { LOCAL_VSM_BORDER, LOCAL_VSM_SLOT_STRIDE } from "../../gpu/GpuLocalVsmAbi.js";
import { VSM_FILTER_NOISE_PHASES } from "../../gpu/GpuVsmFilterAbi.js";
import { vsmSamplingDescriptorCount } from "../vsm/VsmSamplingPublicationPass.js";
import { VsmInvalidationPass } from "../vsm/VsmInvalidationPass.js";
import { STREAMING_CAMERA_WORDS, STREAMING_CUT_TRANSLATION, STREAMING_CUT_ROTATION, STREAMING_CUT_PROJECTION, streamingCameraState, streamingCameraMotionIntensity, STARTUP_STAGING_BUDGET_MS, MOVING_STAGING_BUDGET_MS, STABLE_STAGING_BUDGET_MS, STREAMING_PUBLICATION_MODELS, createPackedHierarchyView, packedPreviousHzb } from "./StreamingCamera.js";
import { renderEmptySceneFrame } from "./EmptySceneFrame.js";
import { selectLocalLightRouting } from "../../shaders/lighting/megalights_v2.js";

export interface RendererInitializeOptions {
  vsmResourceBudget?: VsmResourceBudget;
  context?: GPUCanvasContext;
  adapter?: GPUAdapter;
  device?: GPUDevice;
  config?: RendererConfig;
}

export interface ViewObservation {
  readonly view: View;
  readonly state: ViewRenderState;
  readonly scene: Scene;
  readonly world: WorldRenderState;
  readonly authored: PerspectiveCamera;
  readonly revision: number;
  readonly worldMatrix: Float64Array;
  readonly projection: Float32Array;
  readonly configuration: readonly unknown[];
  readonly targetExtent: readonly [number, number];
  readonly sceneRevision: number;
  readonly lightRevision: number;
  readonly environmentRevision: number;
  readonly sourceRevision: number;
  readonly weatherRevision: number;
  readonly postProcessRevision: number;
  readonly sources: readonly (readonly [object, number, number])[];
}
export interface ViewFrameBatch {
  readonly frame: FrameEncoding;
  readonly worlds: Set<Scene>;
  readonly commits: ((fence: Promise<void>) => void)[];
  readonly aborts: ((cause: unknown) => void)[];
  readonly targets: Map<object, GPUTexture>;
  readonly vsm: Map<
    Scene,
    {
      generation: VsmGenerationState;
      projection: VsmDirectionalFrameConstants | null;
      wpo: VsmFoliageWpoFrame;
    }
  >;
  readonly observations: readonly ViewObservation[];
  readonly motion: Map<Scene, number>;
  readonly movingBounds: Map<
    Scene,
    {
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    } | null
  >;
  readonly worldEnvironment: Map<Scene, number | null | undefined>;
  readonly mediaSnapshots: Map<Scene, ReturnType<Scene["volumetrics"]["snapshot"]>>;
  readonly environmentSnapshots: Map<Scene, ReturnType<Scene["physical_environment"]["snapshot"]>>;
  readonly devicePrepared: Set<object>;
  /** Card D4 single-heavy-event exclusivity token per frame (`bank-growth`, `pso-switch`, `vg-vt-upload`, `vsm-invalidation`). */
  heavyEvent: FrameHeavyEvent;
}

export type FrameHeavyEvent =
  | null
  | "bank-growth"
  | "pso-switch"
  | "vg-vt-upload"
  | "vsm-invalidation";

/** Card D4 single-heavy-event mutex arbitration for VSM full invalidation.
 * Never defers before initial VSM convergence; once converged, defers non-structural full
 * invalidation by 1 frame if another heavy event already claimed the current frame. */
export function arbitrateVsmInvalidationMutex(
  heavyEvent: FrameHeavyEvent,
  fullInvalidate: boolean,
  initialConverged: boolean
): { readonly nextHeavyEvent: FrameHeavyEvent; readonly deferInvalidation: boolean } {
  if (!fullInvalidate) {
    return { nextHeavyEvent: heavyEvent, deferInvalidation: false };
  }
  if (heavyEvent === null || heavyEvent === "vsm-invalidation") {
    return { nextHeavyEvent: "vsm-invalidation", deferInvalidation: false };
  }
  if (!initialConverged) {
    return { nextHeavyEvent: heavyEvent, deferInvalidation: false };
  }
  return { nextHeavyEvent: heavyEvent, deferInvalidation: true };
}

export interface RendererCapabilities {
  readonly features: readonly string[];
  readonly limits: Readonly<Record<string, number>>;
  readonly record: import("../../gpu/WebGpuCapabilityRecord.js").WebGpuCapabilityRecord;
}

export interface AssetReleaseRenderOptions {
  readonly signal?: AbortSignal;
  /** Optional camera for a cooked index; ordinary render views still choose GPU admission. */
  readonly camera?: PerspectiveCamera;
  /** Runs once per live material before its first GPU publication. */
  readonly onMaterial?: (material: StandardMaterial, materialIndex: number) => void;
  /** Optional scene modelIndex -> prebaked OctahedralImpostorAtlas layer binding for cooked scenes. */
  readonly impostorByModel?: ReadonlyMap<number, CookedModelImpostorBinding>;
}

interface ReleaseRenderAttachment {
  readonly lifetime: AbortController;
  attachment?: ProgressiveReleaseAttachment;
  pending?: Promise<void>;
  error?: unknown;
}

/**
 * 渲染器始终按 CSS 像素分辨率渲染。
 *

/** Single Renderer composition root; Phase 2 material evaluation is being rebuilt in place. */
export class Renderer {
  private readonly startup = {
    initializeStartedAtMs: null as number | null,
    initializeReadyAtMs: null as number | null,
    firstPrepareStartedAtMs: null as number | null,
    firstPrepareReadyAtMs: null as number | null,
    firstGraphLowerMs: null as number | null,
    firstSceneViewPrepareMs: null as number | null,
    firstEncodeMs: null as number | null,
    firstFinishMs: null as number | null,
    firstSubmitMs: null as number | null,
    firstSubmittedAtMs: null as number | null,
    firstCompletedAtMs: null as number | null,
    firstFullMaterialCompletedAtMs: null as number | null,
    firstFullOpticalCompletedAtMs: null as number | null,
    lastOpticalReceipt: null as null | { readonly frameIndex: number; readonly complete: boolean; readonly reasons: readonly string[]; readonly demanded: readonly OpticalDomain[]; readonly produced: readonly OpticalDomain[]; readonly consumed: readonly OpticalDomain[] },
    sceneSubmissions: 0,
    sceneSubmitGapsOver50Ms: 0,
    maxSceneSubmitGapMs: 0,
    firstQueueCompletionMs: null as number | null,
    publicationAdmissionMs: null as number | null,
    publicationBuildMs: null as number | null,
    textureProductsMs: null as number | null,
    nativeMaterialsMs: null as number | null,
    firstViewAdmission: null as (SceneAdmissionEvidence & { prepareMs: number }) | null
  };
  private lastStartupSceneSubmitAt: number | null = null;
  private startupOpticalSession: { readonly scene: Scene; readonly view: View; readonly state: ViewRenderState; readonly world: WorldRenderState; readonly sceneEpoch: number; readonly worldEpoch: number; readonly deviceEpoch: number; readonly token: object;readonly progress:StartupOpticalDomainProgress } | null = null;

  initializationEvidence(scene?: Scene) {
    const pipelines = this.pipelinePreparationEvidence();
    return Object.freeze({
      ...this.startup,
      backgroundDrainCompletedAtMs: pipelines.backgroundDrainCompletedAtMs,
      timeOriginMs: performance.timeOrigin,
      clock: "performance.now; durations are CPU wall/queue observation, not GPU timestamps",
      bootstrapShading: scene ? this.sceneUsesBootstrapShading(scene) : false,
      pipelines,
      refinement: scene ? (this._sceneRefinement.get(scene)?.evidence() ?? null) : null,
      streaming: scene ? (this._publications.get(scene)?.streamingEvidence ?? null) : null
    });
  }

  private readonly pipelineReadiness = new WeakMap<
    ViewRenderState,
    {
      key: string;
      ready: boolean;
      error?: unknown;
      pending?: Promise<void>;
    }
  >();
  private readonly scenePipelineReadiness = new WeakMap<ViewRenderState, Map<string, {
    ready: boolean; error?: unknown; pending?: Promise<void>;
  }>>();
  private initialPipelinePreparation: Promise<unknown> = Promise.resolve();
  private initialPreparationJobIds: readonly number[] = [];
  private scenePreparationJobIds: readonly number[] = [];
  private readonly observedWakeups = new WeakSet<Promise<unknown>>();

  private observePendingWakeup(task: Promise<unknown> | undefined | null): void {
    if (!task || this.observedWakeups.has(task)) {
      return;
    }
    this.observedWakeups.add(task);
    void task.then(
      () => {
        if (!this._destroyed && !this._deviceLost) {
          this._frameCoordinator.onFrameAvailable.send0();
        }
      },
      () => {
        if (!this._destroyed && !this._deviceLost) {
          this._frameCoordinator.onFrameAvailable.send0();
        }
      }
    );
  }

  /** Preparation uses only actual scene facts and selected owner descriptors.
   * A pending profile never enters frame/history transactions. */
  private canPreparePipelines(
    runtime: GpuRenderWorldRuntime,
    scene: Scene,
    state = this._defaultViewState,
    world = this.obtainWorldState(scene),
    fullUpgrade = false,
    fallbackToggles?: ReadyHotToggleSnapshot
  ): boolean {
    const native = runtime.nativeMaterials!;
    const bootstrap = fallbackToggles ? false : native.bootstrapShading && !fullUpgrade;
    const publication = fallbackToggles
      ? (native.committedPublication ?? native.publication)
      : fullUpgrade
        ? (native.fullUpgradePublication ?? native.publication)
        : native.publication;
    const cloudsSnapshot = scene.physical_environment.weather.snapshot();
    const cloudsEnabled = fallbackToggles ? fallbackToggles.cloudsEnabled : !bootstrap && cloudsSnapshot.enabled;
    const fogEnabled = fallbackToggles ? fallbackToggles.fogEnabled : !bootstrap && scene.volumetrics.enabled;
    const fogShadows = fallbackToggles ? fallbackToggles.fogShadows : scene.volumetrics.heightFog.shadows;
    const fogLocalLighting = fallbackToggles ? fallbackToggles.fogLocalLighting : scene.volumetrics.heightFog.localLighting;
    const froxelFogActive = fallbackToggles
      ? fallbackToggles.froxelFogActive
      : fogEnabled && scene.volumetrics.heightFog.froxelEnabled;
    const fogRgbExtinction=fogEnabled&&fogUsesRgbExtinction(scene.volumetrics.snapshot());
    const lit = native.hasLit || fogEnabled;
    const ao = this._ambientOcclusionSettings;
    const aoEnabled =
      !bootstrap && native.hasOpaqueLit && ao.enabled && ao.strength > 0 && publication.bins.length > 0;
    const sunAboveHorizon = scene.physical_environment.sunDirectionWorld[1]! > -0.01;
    const shadow =
      !bootstrap && lit &&
      world.physical !== null &&
      scene.physical_environment.solarEnabled &&
      sunAboveHorizon &&
      this._shadowVisibilityEnabled &&
      world.vsm !== null &&
      world.vsm.profile !== "shadow-disabled";
    const localShadowsReady =
      !bootstrap &&
      native.hasLit &&
      this._vsmSettings.localShadowsEnabled &&
      world.vsm !== null &&
      world.vsm.profile !== "shadow-disabled" &&
      world.vsm.capabilities.localReservedSlots > 0;
    const policy = frameTemporalPolicy({
      internalWidth: state.width,
      internalHeight: state.height,
      outputWidth: state.outputWidth,
      outputHeight: state.outputHeight,
      fsr3Enabled: this.fsr3_enabled && state.temporalEnabled
    });
    const temporalPipelinesActive = policy !== "bypass";
    const debug = this._render_debug_view;
    const temporalDebug =
      debug === RenderDebugViewValue.Velocity ||
      debug === RenderDebugViewValue.HistoryValidity ||
      debug === RenderDebugViewValue.Reactive;
    const reflectionEnabled = fallbackToggles
      ? fallbackToggles.reflectionEnabled
      : !bootstrap &&
        native.hasOpaqueLit &&
        runtime.instanceCount > 0 &&
        this._screenSpaceReflectionsSettings.enabled &&
        this._screenSpaceReflectionsSettings.strength > 0;
    const hasMicroVis = publication.bins.some(
      (bin) => publication.descriptor(bin.programIndex).microVisAttr === true
    );
    const compact = publication.bins.length > 1 || hasMicroVis;
    const globalIllumination = !bootstrap && native.hasOpaqueLit && this._globalIlluminationSettings.enabled;
    const lightRecords = !bootstrap && lit && scene.lights.elements.length > 0;
    const localLightRecords = !bootstrap && lit && this.sceneHasDirectLights(scene);
    const visibilityDiagnostics = this._instrumentation.visibilityDiagnostics;
    // Native code and bindings have their own complete ready publication.
    // Generic View pipelines depend on empty/compact/lighting profiles, not
    // the identity of every streamed material directory. VSM retains its
    // actual publication dependency because it prepares caster classes here.
    const revision = fallbackToggles
      ? native.committedRevision
      : fullUpgrade
        ? (native.fullUpgradeRevision ?? native.revision)
        : native.revision;
    const nativeProfile = `${shadow ? `${native.identity}/${revision}` : String(publication.bins.length === 0)}/${Number(native.hasDeferredExtended)}/${Number(native.hasDeferredCoat)}/${Number(native.hasDeferredTranslucency)}/${publication.deferredLightingProfiles.map((profile) => `${profile.vsmFilter ?? "stable-pcf"}/${Boolean(profile.clouds)}/${profile.reflections}`).join(",")}`;
    const precipFlags = this.scenePrecipitationFlags(scene);
    const precipOcclusionEnabled = !bootstrap && precipFlags.occlusionEnabled;
    const precipEnabled = !bootstrap && precipFlags.precipitationEnabled;
    const lightningBoltPrepare = !bootstrap && precipFlags.lightningBoltPrepare;
    const windSnapshot = scene.wind.snapshot();
    const windActive = isWindSnapshotActive(windSnapshot);
    const windWpoActive =
      shadow &&
      native.hasWindAnimated &&
      windActive &&
      windSnapshot.maxDisplacement > 0;
    const separateStaticDynamic = shadow && this._vsmSettings.separateStaticDynamicCache;
    const vsmRasterMode: VsmGeometryRasterMode = separateStaticDynamic
      ? "separated"
      : windWpoActive
        ? "unified-wind"
        : "unified";
    const hasSunShadow = (() => {
      if (!native.hasLit || bootstrap || world.physical === null) return false;
      if (shadow) return true;
      if (!this._shadowVisibilityEnabled) return false;
      const gcActive =
        scene.groundCoverSurface !== null && scene.groundCoverLayers.some((l) => l.enabled);
      const cs = scene.contactShadows;
      const wanted = cs.enabled === true || (cs.enabled === "auto" && gcActive);
      if (!wanted) return false;
      const pe = scene.physical_environment;
      return pe.solarEnabled && pe.sunDirectionWorld[1]! > -0.15;
    })();
    const hasOit = !bootstrap && publication.hasOitRoutes && runtime.oitInstanceCount > 0;
    const hasSeparateTranslucency =
      !bootstrap && publication.hasSeparateTranslucencyRoutes && runtime.separateTranslucencyCount > 0;
    const hasRefractiveTransmission =
      !bootstrap && publication.hasRefractiveTransmission && runtime.refractiveInstanceCount > 0;
    const hasTransparency = hasOit || hasSeparateTranslucency || hasRefractiveTransmission;
    const fogDirectionalIncident=world.physical!==null&&froxelFogActive&&(reflectionEnabled||hasRefractiveTransmission)&&fogUsesDirectionalIncident(scene.volumetrics.snapshot());
    const rawLocalLightDemand = this.sceneLocalLightDemand(scene, localShadowsReady);
    const hasTransmissiveLocalShadows =
      (this.device.limits.maxStorageBuffersPerShaderStage ?? 8) >= 11 &&
      rawLocalLightDemand.localShadowCasters &&
      publication.hasTransparentShadowOptics;
    const localLightDemand = {
      ...rawLocalLightDemand,
      hasLocalContactShadows: false,
      hasIndependentSourceClosures: native.hasDeferredIndependent,
      hasTransmissiveShadowCasters: hasTransmissiveLocalShadows,
      ...(aoEnabled ? { aoMode: ao.mode } : {})
    };
    const localLightRouting = selectLocalLightRouting({
      localLightCount: localLightDemand.localLightCount,
      hasDirectionalLights: localLightDemand.hasDirectionalLights,
      hasShadowedRectAreaLights: localLightDemand.hasShadowedRectAreaLights,
      hasLocalShadows: localLightDemand.localShadowCasters,
      hasTransmissiveShadowCasters: hasTransmissiveLocalShadows,
      hasIndependentSourceClosures: localLightDemand.hasIndependentSourceClosures,
      hasAuthoredSourceRadiometry: localLightDemand.hasAuthoredSourceRadiometry,
      hasShadowedSpotCoverageRisk: localLightDemand.hasShadowedSpotCoverageRisk
    });
    if (!bootstrap && lit && rawLocalLightDemand.authoredRadiometry) {
      // Source radiometry requires the true sampled emitter even when there
      // is only one admitted light or no Local VSM slot yet.
      const stableMega = localLightRouting === "megaLightsV2" && localLightDemand.hasAuthoredSourceRadiometry;
      const demand = {
        opaqueLocal: native.hasOpaqueLit ? (stableMega ? "megaLightsV2" as const : "direct" as const) : "none" as const,
        forwardOrTransparency: hasOit || hasSeparateTranslucency,
        fogLocal: froxelFogActive && fogLocalLighting
      };
      for (const light of rawLocalLightDemand.authoredRadiometry) assertInternalLightRadiometryReady(light,demand);
    }
    const localLightModeBucket =
      localLightRouting === "none"
        ? `none-${Number(localLightDemand.hasAmbientFill)}`
        : localLightRouting === "megaLightsV2"
          ? `megaV2-${Number(localLightDemand.localShadowCasters)}-${Number(localLightDemand.hasShadowedRectAreaLights)}-${Number(localLightDemand.hasUnshadowedRectAreaLights)}-${Number(localLightDemand.hasPunctualLocalLights)}-${localLightDemand.activeShadowedRectAreaLightCount}-${Number(hasTransmissiveLocalShadows)}-${Number(localLightDemand.hasAmbientFill)}-${Number(localLightDemand.hasIndependentSourceClosures)}-${Number(localLightDemand.hasAuthoredSourceRadiometry)}-${Number(localLightDemand.authoredSourceShadowsRequired)}-${Number(localLightDemand.hasShadowedSpotCoverageRisk)}`
          : `direct-${Number(localLightDemand.localShadowCasters)}-${Number(localLightDemand.hasUnshadowedRectAreaLights)}-${Number(localLightDemand.hasAmbientFill)}`;
    const hasGroundCover =
      !bootstrap &&
      scene.groundCoverSurface !== null &&
      scene.groundCoverLayers.some((l) => l.enabled);
    const hasGroundCoverMesh =
      hasGroundCover && scene.groundCoverLayers.some((l) => l.enabled && l.mesh !== undefined);
    const hasImpostors =
      !bootstrap &&
      runtime.hasImpostors &&
      this._graphics.impostorAtlas.hasLayers &&
      scene.impostorSwitchPixels > 0;
    // Decoupled from `${state.width}x${state.height}` and native-vs-upscale policy so renderScale switches hit O(1) cache.
    const key = `cloudgrid-${cloudsSnapshot.quality}/${cloudsSnapshot.viewDivisor ?? CLOUD_VIEW_DIVISOR_DEFAULT}/${cloudsSnapshot.viewPhaseStride ?? "auto"}/${cloudsEnabled}/${fogEnabled}/${froxelFogActive}/${fogRgbExtinction}/${fogDirectionalIncident}/${precipOcclusionEnabled}/${precipEnabled}/${lightningBoltPrepare}/${fogShadows}/${fogLocalLighting}/${scene.physical_environment.source}/${hasTransparency}/${hasOit}/${hasSeparateTranslucency}/${hasRefractiveTransmission}/${hasGroundCover}/${hasGroundCoverMesh}/${hasImpostors}/${this.weatherDiagnosticsEnabled()}/${world.identity}/${nativeProfile}/${state.format}/${lit}/${shadow}/${this._vsmSettings.dirtyPageBudget}/${vsmRasterMode}/${hasSunShadow}/${aoEnabled ? `${ao.mode}` : "off"}/${temporalPipelinesActive}/${this.bloom_enabled}/${this._lensFlareSettings.enabled}/${scene.postProcess.localExposure.enabled}/${scene.postProcess.depthOfField.enabled}/${scene.postProcess.motionBlur.enabled}/${debug}/${reflectionEnabled}/gi-${globalIllumination}/${compact}/${this.packed_visibility_hzb_enabled}/${this.packed_visibility_current_hzb_late_recheck_enabled}/${Boolean(scene.lights.environment)}/native/${lightRecords}/${localLightRecords}/${localLightModeBucket}/visibility-${visibilityDiagnostics}`;
    const geometryBanks = activeGeometryBankCount(this._graphics.device);
    const profileKey = `${bootstrap}/${runtime.hierarchyMaxDepth}/${geometryBanks}/${key}`;
    let readiness = this.scenePipelineReadiness.get(state);
    if (!readiness) {
      readiness = new Map();
      this.scenePipelineReadiness.set(state, readiness);
    }
    const current = readiness.get(profileKey);
    if (fallbackToggles) {
      return Boolean(current && current.error === undefined && current.ready);
    }
    if (current) {
      if (current.error !== undefined) {
        throw current.error;
      }
      readiness.delete(profileKey);
      readiness.set(profileKey, current);
      return current.ready;
    }
    const candidate: { ready: boolean; error?: unknown; pending?: Promise<void> } = { ready: false };
    const preparationJob = this.devtools.beginObservedJob("Renderer", "scene-pipeline-prepare");

    readiness.set(profileKey, candidate);
    if (readiness.size > 16) {
      readiness.delete(readiness.keys().next().value!);
    }
    this.startup.firstPrepareStartedAtMs ??= performance.now();
    const compileQueue = PipelineCompilationQueue.forDevice(this.device);
    compileQueue.armFirstUseObservation();
    const jobs: Promise<unknown>[] = [this.initialPipelinePreparation];
    const prepareStage = compileQueue.trackStage(
      {
        caller: "RendererCore.canPreparePipelines",
        phase: fullUpgrade ? "material-upgrade" : bootstrap ? "scene-prepare" : "view-prepare",
        dependencies: this.initialPreparationJobIds
      },
      () => {
        try {
      const wantSharedShadowVolume =
        world.physical !== null &&
        ((froxelFogActive && fogShadows) ||
          (!captureAmortizationOff("revert.m2-shv-decouple-fog") &&
            (hasOit || hasSeparateTranslucency) &&
            this._shadowVisibilityEnabled &&
            scene.physical_environment.solarEnabled));
      const wantShadowCwbvh =
        globalIllumination ||
        hasRefractiveTransmission ||
        (froxelFogActive && publication.bins.length > 0) ||
        (this._shadowVisibilityEnabled &&
          (hasSunShadow ||
            localLightDemand.hasShadowedRectAreaLights ||
            localLightDemand.hasShadowedSpotCoverageRisk ||
            hasTransmissiveLocalShadows ||
            (localLightDemand.hasIndependentSourceClosures && rawLocalLightDemand.localSourceShadowCasters) ||
            (rawLocalLightDemand.localSourceShadowCasters&&publication.transparentRoutes.some(route=>!route.unlit&&!route.refractive&&
              ((route.order==="oit"&&hasOit)||(route.order==="separate"&&hasSeparateTranslucency)))) ||
            localLightDemand.authoredSourceShadowsRequired ||
            localLightDemand.localLightCount > 8));
      // LPT scheduling: enqueue the heaviest PSOs first so they never form a long tail at the end of the worker queue.
      if (hasRefractiveTransmission) {
        jobs.push(state.solidGlassRefraction.prepareSharedTransport());
        if(wantShadowCwbvh)jobs.push(state.refractiveCaustics.prepare(undefined,false,false,captureSceneFieldCandidate()));
      }
      jobs.push(
        this._visibilityFeature.preparePipelines(
          {
            product: true,
            hierarchyMaxDepth: runtime.hierarchyMaxDepth,
            banks: geometryBanks
          },
          this.packed_visibility_hzb_enabled,
          this.packed_visibility_current_hzb_late_recheck_enabled,
          shadow
        ),
        state.surface.preparePipelines(
          publication.bins.length === 0,
          publication,
          hasSunShadow,
          localLightDemand,
          {
            hasDeferredExtended: native.hasDeferredExtended,
            hasDeferredCoat: native.hasDeferredCoat,
            hasDeferredTranslucency: native.hasDeferredTranslucency
          }
        ),
        this.presentFor(state.format).preparePipelines(debug !== RenderDebugViewValue.None && !isNativeSurfaceOverlay(debug), isNativeSurfaceOverlay(debug)),
        state.exposure.preparePipelines()
      );
      if (hasSunShadow) {
        jobs.push(
          this._sunShadowPass.preparePipelines(
            this._vsmSettings.filterMode,
            shadow,
            PipelineCompilationPriority.Normal,
            publication.hasTransparentShadowOptics
          )
        );
      }
      if (windActive || native.hasWindAnimated || hasGroundCover) {
        jobs.push(this._graphics.globalWind.preparePipelines());
      }
      if (visibilityDiagnostics) {
        jobs.push(this._visibilityCounter.preparePipelines(this._graphics));
      }
      if (
        this.packed_visibility_hzb_enabled ||
        this.packed_visibility_current_hzb_late_recheck_enabled ||
        globalIllumination ||
        reflectionEnabled ||
        aoEnabled
      ) {
        jobs.push(HierarchicalZBuffer.preparePipelines(this._graphics));
      }
      if (compact) {
        jobs.push(NativeExecutionBins.preparePipelines(this._graphics, true));
      }
      if (localLightRecords) {
        jobs.push(state.localLights.ready);
      }
      if (lightRecords) {
        jobs.push(GPUDatabase.preparePipelines(this._graphics));
      }
      if (reflectionEnabled) {
        const reflOpticalProfile =
          world.physical && fogEnabled ? "cloud" : world.physical ? "air" : "none";
        const reflPrepareOptions = {
          bankCount: geometryBanks,
          hasSurfaceCache: globalIllumination,
          hasCoat: native.hasDeferredCoat,
          withWpo:native.hasWindAnimated,
          sourceHeight:world.worldQuery?.currentSnapshot?.fullMaterials?.materials.hasSourceHeight===true,
          secondaryExact:true,sharedTransport:true,
          rgbExtinction:fogRgbExtinction,
          directionalIncident:fogDirectionalIncident,
          hasTransparentShadowCasters: publication.hasTransparentShadowOptics
        };
        if (state.reflection) {
          jobs.push(state.reflection.prepareOpticalProfile(reflOpticalProfile, reflPrepareOptions));
        } else if (state.reflectionReady) {
          jobs.push(
            state.reflectionReady.then(() =>
              state.reflection ? state.reflection.prepareOpticalProfile(reflOpticalProfile, reflPrepareOptions) : undefined
            )
          );
        }
      }
      if (temporalPipelinesActive) {
        jobs.push(state.nativeTaa.preparePipelines(policy === "upscale"));
      }
      if (temporalPipelinesActive || temporalDebug) {
        jobs.push(state.seed.preparePipelines());
      }
      if (this.bloom_enabled) {
        jobs.push(this._bloom.preparePipelines(this._lensFlareSettings.enabled));
      }
      if (scene.postProcess.localExposure.enabled) {
        jobs.push(this._localExposure.preparePipelines());
      }
      if (scene.postProcess.depthOfField.enabled) {
        jobs.push(this._depthOfField.preparePipelines());
      }
      if (scene.postProcess.motionBlur.enabled) {
        jobs.push(this._motionBlur.preparePipelines());
      }
      jobs.push(
        this._environmentResolve.preparePipelines({
          physical: world.physical !== null,
          oit: hasOit,
          masks: temporalPipelinesActive && (hasOit || cloudsEnabled),
          clouds: cloudsEnabled,
          fog: world.physical !== null && fogEnabled,
          rgbExtinction:fogRgbExtinction,
          diagnostic: this.weatherDiagnosticsEnabled()
        })
      );
      if (hasOit) {
        const layerBytes = state.transparency.oitLayerBytes(state.width,state.height);
        if (
          layerBytes > this.device.limits.maxStorageBufferBindingSize ||
          layerBytes > this.device.limits.maxBufferSize
        ) {
          throw new RangeError(
            "Transparency fragment arena exceeds negotiated full-resolution storage capacity"
          );
        }
        jobs.push(state.transparency.preparePipelines());
      } else if (hasSeparateTranslucency) {
        jobs.push(state.transparency.prepareSeparatePipelines());
      }
      if (world.physical && cloudsEnabled) {
        jobs.push(
          world.physical.clouds.prepare(),
          world.physical.ibl.prepareCloudPipelines(),
          state.clouds.prepare(this.weatherDiagnosticsEnabled())
        );
      }
      if (world.physical && froxelFogActive) {
        jobs.push(
          state.fog.prepare({
            shadows: shadow && fogShadows,
            localLights: fogLocalLighting && localLightRecords,
            sharedShadowVolume: wantSharedShadowVolume && shadow && fogShadows,
            giCoupling: globalIllumination,
            shadowCwbvh: !globalIllumination && wantShadowCwbvh,
            rgbExtinction:fogRgbExtinction,
            directionalIncident:fogDirectionalIncident
          })
        );
      }
      if (wantSharedShadowVolume) {
        if (wantShadowCwbvh) {
          jobs.push(
            state.sharedShadowVolume.prepare({
              vsm: shadow,
              clouds: cloudsEnabled,
              cwbvh: true,
              transmissive: publication.hasTransparentShadowOptics
            })
          );
        } else {
          jobs.push(
            state.sharedShadowVolume.prepare({
              vsm: shadow,
              clouds: cloudsEnabled,
              cwbvh: false
            })
          );
        }
      }
      if (precipOcclusionEnabled) {
        jobs.push(
          state.precipitationOcclusion.preparePipelines({
            hierarchyMaxDepth: runtime.hierarchyMaxDepth,
            banks: geometryBanks
          })
        );
      }
      if (precipEnabled) {
        jobs.push(state.precipitation.preparePipelines());
      }
      if (hasGroundCover) {
        const gcPhysicalSun = world.physical !== null && scene.physical_environment.source === "physical";
        jobs.push(
          this._groundCoverPass.preparePipelines({
            vsmFilter: gcPhysicalSun && shadow && !hasSunShadow ? "point" : null,
            temporal: true,
            physicalSun: gcPhysicalSun,
            hasLights: lit,
            windEnabled: true,
            sunShadowMask: hasSunShadow,
            surfaceWeather: precipOcclusionEnabled,
            hasMeshLayers: hasGroundCoverMesh
          })
        );
      }
      if (hasImpostors) {
        const impPhysicalSun = world.physical !== null && scene.physical_environment.source === "physical";
        jobs.push(
          this._impostorPass.preparePipelines({
            vsmFilter: impPhysicalSun && shadow ? "stable-pcf" : null,
            temporal: true,
            physicalSun: impPhysicalSun,
            hasLights: lit,
            surfaceWeather: precipOcclusionEnabled,
            shadows: shadow
          })
        );
      }
      if (lightningBoltPrepare) {
        jobs.push(state.lightningBolt.preparePipelines());
      }
      if (world.physical) {
        jobs.push(world.physical.preparePipelines(!bootstrap), state.atmosphereView.preparePipelines());
      }
      if (scene.physical_environment.source === "authored" && scene.lights.environment) {
        jobs.push(prepareAuthoredEnvironmentPipelines(this._graphics));
      }
      if (shadow) {
        jobs.push(
          native.prepareShadowPipelines(
            Math.min(world.vsm!.capabilities.residentSlots, Math.max(this._vsmSettings.dirtyPageBudget, 32)),
            fullUpgrade,
            world.vsm!.capabilities.residentSlots,
            vsmRasterMode
          ),
          world.depthBounds!.preparePipelines(),
          this._vsmReceiverDemand.preparePipelines({
            transparent: hasTransparency,
            media: fogEnabled
          }),
          this._vsmAllocatePages.preparePipelines(),
          this._vsmAtlasRaster.preparePipelines(),
          this._vsmInvalidation.preparePipelines()
        );
      }
      if (localLightDemand.localShadowCasters) {
        jobs.push(
          this._localVsmPass.preparePipelines({
            hierarchyMaxDepth: runtime.hierarchyMaxDepth,
            banks: geometryBanks
          })
        );
      }
      if (isSssrDebug(debug)) {
        jobs.push(this._sssrDebug.preparePipelines(sssrDebugPipeline(debug, reflectionEnabled)));
      } else if (debug !== RenderDebugViewValue.None) {
        jobs.push(
          this._renderDebugViewPass.preparePipelines(
            debug === RenderDebugViewValue.AmbientOcclusionTemporal
              ? RenderDebugViewValue.AmbientOcclusion
              : debug,
            aoEnabled,
            ambientOcclusionConsumer(ao)
          )
        );
      }
      candidate.pending = Promise.all(jobs).then(
        () => {
          this.devtools.endObservedJob(preparationJob, "succeeded");
          if (!this._destroyed && !this._deviceLost) {
            candidate.ready = true;
            this.startup.firstPrepareReadyAtMs ??= performance.now();
            this._frameCoordinator.onFrameAvailable.send0();
          }
        },
        (error: unknown) => {
          this.devtools.endObservedJob(
            preparationJob,
            "failed",
            error instanceof Error ? error.message : String(error)
          );
          candidate.error = error;
          if (!this._destroyed && !this._deviceLost) {
            this._frameCoordinator.onFrameAvailable.send0();
          }
        }
      );
    } catch (error) {
      void Promise.all(jobs).catch(() => undefined);
      this.devtools.endObservedJob(
        preparationJob,
        "failed",
        error instanceof Error ? error.message : String(error)
      );
      candidate.error = error;
      throw error;
    }
      }
    );
    if (prepareStage.jobIds.length > 0) {
      this.scenePreparationJobIds = prepareStage.jobIds;
    }
    return false;
  }

  // The native direct-light function consumes authored directional records as
  // well as every actual active point/spot/rect work product, exactly as published
  // by LightDatabase. The old ambient-fill execution role does not change admission.
  private sceneHasDirectLights(scene: Scene): boolean {
    for (const light of scene.lights.elements) {
      if ((light as import("../../light/DirectionalLight.js").DirectionalLight).isDirectionalLight) {
        return true;
      }
      const intensity = Number(light.intensity ?? 0);
      const col = light.color;
      const hasRadiance =
        intensity > 0 &&
        col !== undefined &&
        (Number(col[0] ?? 0) > 0 || Number(col[1] ?? 0) > 0 || Number(col[2] ?? 0) > 0);
      if (!hasRadiance) {
        continue;
      }
      if (
        (light as import("../../light/PointLight.js").PointLight).isPointLight ||
        (light as import("../../light/SpotLight.js").SpotLight).isSpotLight
      ) {
        return true;
      }
      const rectLight = light as import("../../light/RectAreaLight.js").RectAreaLight;
      if (rectLight.isRectAreaLight) return true;
    }
    return false;
  }

  private sceneLocalLightDemand(
    scene: Scene,
    localShadowsAllowed: boolean
  ): {
    readonly localLightCount: number;
    readonly localShadowCasters: boolean;
    readonly localSourceShadowCasters: boolean;
    readonly hasShadowedSpotCoverageRisk: boolean;
    readonly hasShadowedRectAreaLights: boolean;
    readonly hasUnshadowedRectAreaLights: boolean;
    readonly hasPunctualLocalLights: boolean;
    readonly activeShadowedRectAreaLightCount: number;
    readonly hasDirectionalLights: boolean;
    readonly hasAmbientFill: boolean;
    readonly hasAuthoredSourceRadiometry: boolean;
    readonly authoredSourceShadowsRequired: boolean;
    readonly authoredRadiometry?: readonly import("../../light/Light.js").Light[];
  } {
    let localLightCount = 0;
    let localShadowCasters = false;
    let localSourceShadowCasters = false;
    let hasShadowedSpotCoverageRisk = false;
    let hasShadowedRectAreaLights = false;
    let hasUnshadowedRectAreaLights = false;
    let hasPunctualLocalLights = false;
    let activeShadowedRectAreaLightCount = 0;
    let hasDirectionalLights = false;
    const hasAmbientFill = false;
    let authoredRadiometry: import("../../light/Light.js").Light[] | undefined;
    for (const light of scene.lights.elements) {
      if ((light as DirectionalLight).isDirectionalLight) {
        hasDirectionalLights = true;
        continue;
      }
      const intensity = Number(light.intensity ?? 0);
      const col = light.color;
      const hasRadiance =
        intensity > 0 &&
        col !== undefined &&
        (Number(col[0] ?? 0) > 0 || Number(col[1] ?? 0) > 0 || Number(col[2] ?? 0) > 0);
      const rectLight = light as import("../../light/RectAreaLight.js").RectAreaLight;
      const isRect = Boolean(rectLight.isRectAreaLight);
      const isPunctual =
        Boolean((light as import("../../light/PointLight.js").PointLight).isPointLight) ||
        Boolean((light as import("../../light/SpotLight.js").SpotLight).isSpotLight);
      if (hasRadiance && (isRect || isPunctual) && (internalQuadraticSmooth(light)>0 || internalAuthoredDirectionalEmitter(light))) {
        (authoredRadiometry ??= []).push(light);
      }
      if (isRect) {
        if (!hasRadiance) {
          continue;
        }
        localLightCount++;
        if (light.casts_shadow) {
          localSourceShadowCasters = true;
          hasShadowedRectAreaLights = true;
          activeShadowedRectAreaLightCount++;
        } else {
          hasUnshadowedRectAreaLights = true;
        }
        continue;
      }
      if (isPunctual && hasRadiance) {
        localLightCount++;
        hasPunctualLocalLights = true;
        localSourceShadowCasters ||= light.casts_shadow;
        // Source world visibility also owns finite spot support outside the atlas.
        hasShadowedSpotCoverageRisk ||= this._shadowVisibilityEnabled && this._vsmSettings.localShadowsEnabled && light.casts_shadow && Boolean((light as import("../../light/SpotLight.js").SpotLight).isSpotLight);
        // Card H2 Pillar 2: Local VSM serves static Point/Spot only; RectAreaLights route to MegaLightsV2 CWBVH-8.
        if (localShadowsAllowed && light.casts_shadow) {
          localShadowCasters = true;
        }
      }
    }
    return {
      localLightCount,
      localShadowCasters,
      localSourceShadowCasters,
      hasShadowedSpotCoverageRisk,
      hasShadowedRectAreaLights,
      hasUnshadowedRectAreaLights,
      hasPunctualLocalLights,
      activeShadowedRectAreaLightCount,
      hasDirectionalLights,
      hasAmbientFill,
      hasAuthoredSourceRadiometry: !!authoredRadiometry?.length,
      authoredSourceShadowsRequired: this._shadowVisibilityEnabled && (authoredRadiometry?.some(light => light.casts_shadow) ?? false),
      ...(authoredRadiometry ? {authoredRadiometry} : {})
    };
  }

  pipelinePreparationEvidence() {
    return Object.freeze({
      ...PipelineCompilationQueue.forDevice(this.device).evidence(),
      renderCache: this._graphics.render_pipelines.evidence(),
      computeCache: this._graphics.compute_pipelines.evidence()
    });
  }

  /** Failed work stays failed until the caller explicitly retries. No quality
   * reduction or history mutation is used to escape a preparation failure. */
  retryPipelinePreparation(scene: Scene): void {
    const runtime = this._graphics.render_world.runtime(scene);
    if (!runtime) {
      throw new Error("Pipeline retry requires a resident scene");
    }
    for (const state of this.viewStates.values()) {
      this.pipelineReadiness.delete(state);
      this.scenePipelineReadiness.delete(state);
    }
    this.initialPipelinePreparation = Promise.resolve();
    const upgradeFailed = runtime.nativeMaterials?.fullUpgradeError !== undefined;
    runtime.nativeMaterials?.retryPreparation();
    if (upgradeFailed && this._sceneRefinement.get(scene)?.evidence().phase === "failed") {
      this._sceneRefinement.set(scene, new SceneRefinement());
    }
    if (this._defaultViewState.reflectionError !== undefined) {
      this._defaultViewState.reflectionError = undefined;
      this._defaultViewState.reflectionReady = null;
      this._defaultViewState.reflectionInitialization++;
    }
  }
  context!: GPUCanvasContext;
  device!: GPUDevice;
  private _defaultViewState!: ViewRenderState;
  private viewOutput!: ViewOutputPass;
  private readonly viewOutputReady = new Map<GPUTextureFormat, { ready: boolean; error?: unknown }>();
  private readonly presents = new Map<GPUTextureFormat, SurfacePresentPass>();
  private configuredTargets = new WeakSet<GPUCanvasContext>();
  private readonly viewStates = new Map<View, ViewRenderState>();
  private readonly ownedViews = new Set<View>();
  private readonly retiredViewStates = new Set<ViewRenderState>();
  private readonly staleTargets = new Map<View, object>();
  private defaultView: View | null = null;
  private pendingDefaultView: View | null = null;
  private readonly worldStates = new Map<Scene, WorldRenderState>();
  private worldTemplateTaken = false;
  private _graphics!: GraphicsContext;
  private _frameCoordinator!: FrameCoordinator;
  private _environments!: GPUSceneEnvironmentManager;
  private _views!: ViewManager;
  private _visibilityFeature!: VisibilityFeature;
  private _visibilityCounter!: VisibilityCounterPass;
  private _environmentResolve!: EnvironmentResolvePass;
  private _impostorPass!: OctahedralImpostorPass;
  private _groundCoverPass!: GroundCoverPass;
  private _sunShadowPass!: SunShadowPass;
  private _authoredBackgroundExposure = 1;
  private _authoredBackgroundBlur = 0;
  private presentationExposure = 1;
  private defaultFixedExposure: number | undefined;
  private _displayToneMapping: import("../post/PostProcessSettings.js").ToneMappingMode = "engine";
  private _displayToneMappingExplicit = false;
  private _postProcessDefaults: import("../post/PostProcessSettings.js").PostProcessSettingsUpdate | undefined = undefined;
  private readonly postProcessAdoptedScenes = new WeakSet<Scene>();
  private _present!: SurfacePresentPass;
  private _sssrDebug!: SssrDebug;
  private _screenSpaceReflectionsSettings = SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS;
  private _reflectionDebugLobe: 0 | 1 = 0;
  private _environmentRuntime: PhysicalEnvironmentRuntime | null = null;
  private _physicalClearSkyIblUpdatesEnabled = true;
  private _physicalClearSkyProbeHorizontalStepMeters =
    DEFAULT_CLEAR_SKY_PROBE_HORIZONTAL_STEP_METERS;
  private _physicalClearSkyProbeVerticalStepMeters =
    DEFAULT_CLEAR_SKY_PROBE_VERTICAL_STEP_METERS;
  private _bloom!: BloomPass;
  private _localExposure!: LocalExposurePass;
  private _depthOfField!: DiaphragmDofPass;
  private _motionBlur!: MotionBlurPass;
  private _lastPostProcessTimestampMs = 0;
  private _lastPostProcessFps = 60;
  private _renderDebugViewPass!: RenderDebugViewPass;
  private _instrumentation: RendererInstrumentation;
  private readonly diagnosticContext = {
    rendererFrameIndex: 0,
    submissionSerial: null,
    topologyId: null,
    configRevision: 0,
    outputRevision: 0,
    temporalRevision: 0,
    temporalFrameIndex: null as number | null
  };
  private diagnosticInput: Omit<CapturedConfiguration, "revision" | "outputRevision"> = {
    outputWidth: 1,
    outputHeight: 1,
    internalWidth: 1,
    internalHeight: 1,
    cssWidth: null,
    cssHeight: null,
    pixelRatio: 1,
    renderScale: 1,
    admissionProfile: "latency",
    temporalPolicy: "bypass",
    debugViewId: "none",
    values: [],
    alteredWorkload: false,
    alteredReasons: []
  };
  private diagnosticSettings: readonly object[] = [];
  private beginDiagnostics(index: number): FrameHandle | null {
    const context = this.diagnosticContext;
    context.rendererFrameIndex = index;
    context.temporalFrameIndex = null;
    context.topologyId = null;
    if (this.devtools.mode !== "off") {
      context.temporalRevision = this._defaultViewState.temporal.histories.revision("identity");
      const input = this.diagnosticInput;
      input.outputWidth = this._output_resolution.x;
      input.outputHeight = this._output_resolution.y;
      input.internalWidth = this._render_resolution.x;
      input.internalHeight = this._render_resolution.y;
      input.pixelRatio = this.pixel_ratio;
      input.renderScale = this.resolutionScale;
      input.admissionProfile = this._frameCoordinator.admissionProfile;
      input.debugViewId = this._render_debug_view;
      input.temporalPolicy = frameTemporalPolicy({
        internalWidth: input.internalWidth,
        internalHeight: input.internalHeight,
        outputWidth: input.outputWidth,
        outputHeight: input.outputHeight,
        fsr3Enabled: this.fsr3_enabled
      });
      const settings = [
        this._ambientOcclusionSettings,
        this._vsmSettings,
        this._screenSpaceReflectionsSettings,
        this._globalIlluminationSettings
      ];
      const ids = ["ao", "vsm", "sssr", "global-illumination"];
      if (input.values.length === 0 || settings.some((value, i) => value !== this.diagnosticSettings[i])) {
        input.values = settings.map((value, i) => ({
          id: ids[i]!,
          value: JSON.stringify(value),
          status: "available"
        }));
        input.values.push(
          { id: "bloom", value: this.bloom_enabled, status: "available" },
          { id: "hzb", value: this.packed_visibility_hzb_enabled, status: "available" },
          { id: "toneMapping", value: this._displayToneMapping, status: "available" },
          {
            id: "experiment",
            value: JSON.stringify(this._rendererConfig.diagnosticExperiment ?? {}),
            status: "available"
          },
          { id: "shadows", value: this._shadowVisibilityEnabled, status: "available" },
          {
            id: "lateHzb",
            value: this.packed_visibility_current_hzb_late_recheck_enabled,
            status: "available"
          }
        );
        this.diagnosticSettings = settings;
      }
      input.values[4]!.value = this.bloom_enabled;
      input.values[5]!.value = this.packed_visibility_hzb_enabled;
      input.values[6]!.value = this._displayToneMapping;
      input.values[8]!.value = this._shadowVisibilityEnabled;
      input.values[9]!.value = this.packed_visibility_current_hzb_late_recheck_enabled;
      const experiment = this._rendererConfig.diagnosticExperiment;
      const alteredShader =
        Boolean(experiment?.nativeCostSlice && experiment.nativeCostSlice !== "G") ||
        Boolean(experiment?.vsmReceiverDemand) ||
        Boolean(experiment?.nativeSurfaceBinTiming) ||
        Boolean(experiment?.nativeVtProbe);
      input.alteredWorkload =
        this._render_debug_view !== RenderDebugViewValue.None ||
        this._vsmSettings.debugView !== "none" ||
        alteredShader;
      input.alteredReasons.length = 0;
      if (input.alteredWorkload) {
        input.alteredReasons.push(alteredShader ? "selected diagnostic shader" : "selected debug view");
      }
      let revision: number;
      try {
        revision = this._instrumentation.configurationRevision(input);
      } catch (error) {
        if (!(error instanceof RangeError) || !error.message.includes("capacity")) {
          throw error;
        }
        this.diagnosticFailure = error.message;
        if (this.devtools.captureState && !["finalized", "partial"].includes(this.devtools.captureState)) {
          this.devtools.stopCapture("configuration-capacity-exceeded");
        }
        this.devtools.setMode("off");
        return this.devtools.beginAttempt(context);
      }
      context.configRevision = revision;
      context.outputRevision = this._instrumentation.outputRevision;
      this.diagnosticFailure = null;
    }
    return this.devtools.beginAttempt(context);
  }
  private _modelResidency: GpuModelResidency | undefined;
  private readonly _publications = new Map<Scene, ScenePublication>();
  private readonly observedScenes = new Set<Scene>();
  private readonly sceneRetirements = new Map<Scene, Promise<void>>();
  private readonly retiringPublications = new Set<ScenePublication>();
  private readonly _preparingScenes = new Map<Scene, Promise<void>>();
  private readonly _budgetedStartupScenes = new WeakSet<Scene>();
  private readonly releaseAttachments = new Map<Scene, ReleaseRenderAttachment>();
  private readonly explicitPreparation = new Map<Scene, Promise<void>>();
  private _publicationTail: Promise<void> = Promise.resolve();
  private _publicationEncoding: object | null = null;

  private applyRendererPostProcessDefaults(scene: Scene): void {
    if (!this._postProcessDefaults || this.postProcessAdoptedScenes.has(scene)) {
      return;
    }
    this.postProcessAdoptedScenes.add(scene);
    scene.postProcess.adoptDefaults(this._postProcessDefaults);
  }
  private observeScene(scene: Scene): void {
    this.applyRendererPostProcessDefaults(scene);
    if (!this.observedScenes.has(scene)) {
      scene.onDisposed.add(this.onSceneDisposed, this);
      this.observedScenes.add(scene);
    }
  }
  private onSceneDisposed(scene: Scene): void {
    for (const view of [...this.ownedViews]) {
      if (view.scene === scene) {
        view.dispose();
      }
    }
    void this.releaseScene(scene).catch((error) => {
      this._geometryStreamingError = error instanceof Error ? error.message : String(error);
      console.error("Disposed Scene retirement failed", error);
    });
  }

  /** Resolves after current CPU content/membership is admitted and published.
   * render() starts the same preparation automatically for cold structures. */
  async prepare(scene: Scene): Promise<void> {
    const existing = this.explicitPreparation.get(scene);
    if (existing) {
      return existing;
    }
    const ready = this.prepareCompleteScene(scene);
    this.explicitPreparation.set(scene, ready);
    try {
      await ready;
    } finally {
      this.explicitPreparation.delete(scene);
    }
  }

  private async prepareCompleteScene(scene: Scene): Promise<void> {
    const source = this.releaseAttachments.get(scene);
    await this.awaitScenePreparation(scene);
    await source?.pending;
    if (source?.error !== undefined) {
      throw source.error;
    }
    while (source?.attachment?.remaining) {
      await source.attachment.advance();
    }
    source?.attachment?.finishStartup?.();
    source?.lifetime.signal.throwIfAborted();
    await this.prepareScene(scene, true);
    const runtime = this._graphics.render_world.runtime(scene);
    if (runtime) {
      const state = this._defaultViewState;
      const reflectionWanted = this.initialReflectionProfile(runtime.materials) !== "off";
      if (reflectionWanted) {
        await state.reflectionRetirement;
        this.startReflectionPreparation(state, scene);
      }
      await Promise.all([
        reflectionWanted ? state.reflectionReady : Promise.resolve(),
        this.waitForScenePipelines(runtime, scene, state)
      ]);
      if (reflectionWanted && state.reflectionError !== undefined) {
        throw state.reflectionError;
      }
    }
  }

  private async waitForScenePipelines(runtime: GpuRenderWorldRuntime, scene: Scene, state: ViewRenderState): Promise<void> {
    if (this.canPreparePipelines(runtime, scene, state)) {
      return;
    }
    const pending = [...this.scenePipelineReadiness.get(state)!.values()].at(-1)!;
    await pending.pending;
    if (pending.error !== undefined) {
      throw pending.error;
    }
    if (!pending.ready || state.stopped) {
      throw new Error("Scene pipelines retired during preparation");
    }
  }

  /** Attaches a cooked source to ordinary render-driven startup. The source remains
   * caller-owned; releaseScene cancels and detaches it before source.close().
   * Resolves once initial membership is attached, not after GPU preparation.
   * Invalid assets and cancellation reject; the scene cannot attach a second release. */
  async attachAssetRelease(scene: Scene, source: AssetReleaseScene, options: AssetReleaseRenderOptions = {}): Promise<void> {
    const { signal, camera, onMaterial, impostorByModel } = options;
    if (this._destroyed || this._deviceLost || scene.disposed || this.releaseAttachments.has(scene)) {
      throw new Error("Scene cannot attach this cooked release");
    }
    this.observeScene(scene);
    const lifetime = new AbortController();
    const entry: ReleaseRenderAttachment = { lifetime };
    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    this.releaseAttachments.set(scene, entry);
    camera?.update();
    const frustum = camera ? Array.from(camera.frustum) : undefined;
    try {
      entry.pending = source.attachForRendering(scene, frustum, combined, onMaterial, impostorByModel).then((attachment) => {
        entry.attachment = attachment;
      });
      await entry.pending;
      combined.throwIfAborted();
    } catch (error) {
      entry.attachment?.detach();
      lifetime.abort(error);
      if (this.releaseAttachments.get(scene) === entry) {
        this.releaseAttachments.delete(scene);
      }
      throw error;
    } finally {
      entry.pending = undefined;
    }
  }

  private advanceRelease(scene: Scene, exact = false): void {
    const source = this.releaseAttachments.get(scene);
    if (!source?.attachment?.remaining || source.pending || source.error !== undefined ||
        this._preparingScenes.has(scene) || this.explicitPreparation.has(scene) ||
        (!exact && this._publications.get(scene)?.hasUnpublishedModels())) {
      return;
    }
    const attachment = source.attachment;
    source.pending = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
      source.lifetime.signal.throwIfAborted();
      return attachment.advance();
    }).catch((error) => {
      if (!source.lifetime.signal.aborted) {
        source.error = error;
        this._sceneRefinement.get(scene)?.fail(error);
      }
    }).finally(() => {
      source.pending = undefined;
      if (!source.lifetime.signal.aborted) {
        this._frameCoordinator.onFrameAvailable.send0();
      }
    });
  }

  private async awaitScenePreparation(scene: Scene): Promise<void> {
    const pending = this._preparingScenes.get(scene);
    if (pending) {
      // Explicit loading may join an automatic publication which is waiting
      // for its ordinary frame receipt. The caller need not keep rendering to
      // complete a cold prepare. Use the same frame owner and maintenance path;
      // never finish a geometry command privately or wait on visibility.
      let settled = false;
      const completed = pending.finally(() => {
        settled = true;
      });
      void completed.catch(() => {});
      while (!settled) {
        let wake!: () => void;
        const available = new Promise<void>((resolve) => {
          wake = resolve;
        });
        this._frameCoordinator.onFrameAvailable.add(wake);
        try {
          if (this._frameCoordinator.hasPendingTransactions) {
            if (this._frameCoordinator.canBeginFrame) this.submitPreparationFrame();
            else this._frameCoordinator.deferFrame();
          }
          await Promise.race([available, completed]);
        } finally {
          this._frameCoordinator.onFrameAvailable.remove(wake);
        }
      }
      await completed;
    }
  }

  /** Automatic frame preparation publishes complete coarse Models in arrival batches. Explicit
   * prepare(scene) retains its documented whole-scene preload request. */
  private prepareScene(
    scene: Scene,
    preload: boolean,
    frameOwned = !preload,
    admission?: SceneViewAdmission,
    maxModels?: number
  ): Promise<void> {
    if (this._destroyed || this._deviceLost || scene.disposed)
      return Promise.reject(new Error("Cannot prepare an unavailable Renderer or disposed Scene"));
    this.observeScene(scene);
    const pending = this._preparingScenes.get(scene);
    if (pending) return pending;
    this._modelResidency ??= new GpuModelResidency(
      this.device,
      resolveRendererGeometryProductsConfig(this.device.limits, this._initializationConfig)
    );
    let publication = this._publications.get(scene);
    if (
      publication &&
      this._graphics.render_world.runtime(scene) &&
      !(preload && !frameOwned && this.sceneUsesBootstrapShading(scene)) &&
      !publication.hasUnpublishedModels() &&
      publication.captureFields(this._frame_count)
    ) {
      return Promise.resolve();
    }
    if (!publication) {
      publication = new ScenePublication(
        scene,
        this._modelResidency
      );
      this._publications.set(scene, publication);
    }
    const owner = publication;
    const retryingFailure = owner.error !== undefined;
    const started = performance.now();
    const prepared = this.preparePublication(owner, preload, frameOwned, admission, maxModels);
    this._preparingScenes.set(scene, prepared);
    void prepared
      .finally(() => {
        if (admission && this._publications.get(scene) === owner && owner.admissionEvidence) {
          this.startup.firstViewAdmission = Object.freeze({ ...owner.admissionEvidence, prepareMs: performance.now() - started });
        }
        if (
          retryingFailure &&
          owner.error === undefined &&
          this._publications.get(scene) === owner &&
          this._sceneRefinement.get(scene)?.evidence().phase === "failed"
        ) {
          // Explicit successful recovery starts a fresh observer. Old failed
          // waiters stay rejected; late callbacks cannot settle this owner.
          this._sceneRefinement.set(scene, new SceneRefinement());
        }
        if (this._preparingScenes.get(scene) === prepared) this._preparingScenes.delete(scene);
        this._frameCoordinator.onFrameAvailable.send0();
      })
      .catch(() => undefined);
    return prepared;
  }

  /** Speculatively pre-compiles scene-profile fixed-function pipelines while
   * publication admission downloads and decodes metadata/locators, eliminating
   * the idle compiler gap between initialize() and nativeMaterials. GI pipelines
   * run at Background priority so first-frame Material/Normal jobs always preempt. */
  private startScenePipelinePrewarm(scene: Scene, bootstrapOnly = false): void {
    if (this._destroyed || this._deviceLost || !this.device) {
      return;
    }
    const device = this.device;
    const compileQueue = PipelineCompilationQueue.forDevice(device);
    compileQueue.withScope(
      {
        caller: "RendererCore.startScenePipelinePrewarm",
        phase: "prewarm",
        dependencies: this.initialPreparationJobIds
      },
      () => {
    const physical =
      this._environmentRuntime !== null && scene.physical_environment.source === "physical";
    if (bootstrapOnly) {
      if (physical && this._environmentRuntime !== null) {
        void Promise.allSettled([
          this._environmentRuntime.preparePipelines(false),
          this._defaultViewState.atmosphereView.preparePipelines()
        ]);
      }
      return;
    }
    const sunAboveHorizon = scene.physical_environment.sunDirectionWorld[1]! > -0.01;
    const shadowEnabled =
      physical &&
      scene.physical_environment.solarEnabled &&
      sunAboveHorizon &&
      this._shadowVisibilityEnabled &&
      this._vsm !== null &&
      this._vsm.profile !== "shadow-disabled";
    const localLights = this.sceneHasDirectLights(scene);
    const localShadowsPrewarmAllowed =
      this._vsmSettings.localShadowsEnabled &&
      this._vsm !== null &&
      this._vsm.profile !== "shadow-disabled" &&
      this._vsm.capabilities.localReservedSlots > 0;
    const prewarmLightDemand = this.sceneLocalLightDemand(scene, localShadowsPrewarmAllowed);
    const jobs: Promise<unknown>[] = [];

    if (this._globalIlluminationSettings.enabled) {
      const products = this._publications.get(scene)?.products ?? [];
      const maxQueryBytes =
        this._globalIlluminationSettings.profile === "quality"
          ? GI_LEASE_MAX_BYTES_QUALITY
          : GI_LEASE_MAX_BYTES_PERFORMANCE;
      const canInlineCwbvh8 =
        (device.limits?.maxStorageBuffersPerShaderStage ?? 8) >= 15 &&
        !captureAmortizationOff("revert.m3-gi-cwbvh8");
      const fitInline = canInlineCwbvh8
        ? estimateProductsFitGiInlineCache(device, products, maxQueryBytes)
        : false;
      const worldMode =
        !canInlineCwbvh8
          ? "sdf"
          : fitInline === true
            ? "cwbvh8"
            : products.length > 0
              ? "deferred"
              : "auto";
      const runtimeNow = this._graphics.render_world_if_created?.runtime(scene);
      jobs.push(
        GiRenderer.prewarmPipelines(device, {
          profile: this._globalIlluminationSettings.profile,
          physical,
          sunVsm: shadowEnabled,
          bankCount: activeGeometryBankCount(device),
          worldMode,
          instanceCount: runtimeNow?.instanceCount
        })
      );
    }
    if (physical && this._shadowVisibilityEnabled) {
      jobs.push(this._sunShadowPass.preparePipelines(this._vsmSettings.filterMode, true, PipelineCompilationPriority.Background));
    }
    if (isWindSnapshotActive(scene.wind.snapshot())) {
      jobs.push(this._graphics.globalWind.preparePipelines(PipelineCompilationPriority.Background));
    }
    const ao = this._ambientOcclusionSettings;
    if (
      this._screenSpaceReflectionsSettings.enabled ||
      this._globalIlluminationSettings.enabled ||
      (ao.enabled && ao.strength > 0)
    ) {
      jobs.push(HierarchicalZBuffer.preparePipelines(this._graphics));
    }
    if (physical && this._environmentRuntime !== null) {
      jobs.push(
        this._environmentRuntime.preparePipelines(true),
        this._defaultViewState.atmosphereView.preparePipelines()
      );
      if (scene.physical_environment.weather.snapshot().enabled) {
        jobs.push(
          this._environmentRuntime.clouds.prepare(),
          this._environmentRuntime.ibl.prepareCloudPipelines(),
          this._defaultViewState.clouds.prepare(this.weatherDiagnosticsEnabled())
        );
      }
      if (scene.volumetrics.enabled && scene.volumetrics.heightFog.froxelEnabled) {
        jobs.push(
          this._defaultViewState.fog.prepare({
            shadows: shadowEnabled && scene.volumetrics.heightFog.shadows,
            localLights: scene.volumetrics.heightFog.localLighting && localLights
          })
        );
      }
    }
    if (shadowEnabled) {
      jobs.push(
        this._vsmDepthBounds.preparePipelines(),
        this._vsmAllocatePages.preparePipelines(),
        this._vsmAtlasRaster.preparePipelines(),
        this._vsmInvalidation.preparePipelines(),
        ...(prewarmLightDemand.localShadowCasters ? [this._localVsmPass.preparePipelines()] : [])
      );
    } else if (prewarmLightDemand.localShadowCasters) {
      jobs.push(this._localVsmPass.preparePipelines());
    }
    if (jobs.length > 0) {
      void Promise.allSettled(jobs);
    }
      }
    );
  }

  private async preparePublication(
    owner: ScenePublication,
    preload: boolean,
    frameOwned: boolean,
    admission?: SceneViewAdmission,
    maxModels?: number
  ): Promise<void> {
    const content = this._modelResidency!;
    const epoch = this.deviceEpoch;
    const admissionStarted = performance.now();
    const bootstrapPrewarmOnly =
      frameOwned &&
      admission !== undefined &&
      !this._graphics.render_world.runtime(owner.scene) &&
      this._environmentRuntime !== null &&
      owner.scene.physical_environment.source === "physical" &&
      this._render_debug_view === RenderDebugViewValue.None &&
      this._graphics.diagnosticExperiment.nativeCostSlice === undefined;
    this.startScenePipelinePrewarm(owner.scene, bootstrapPrewarmOnly);
    const preparation = owner.prepare(true, preload, admission, maxModels);
    await this.serviceContentCapacityUntil(
      preparation,
      () => {
        const growth = this._publicationTail.then(() =>
          this.prepareContentCapacity(epoch, frameOwned, owner.signal)
        );
        this._publicationTail = growth.catch(() => undefined);
        return growth;
      },
      owner.signal
    );
    this.startup.publicationAdmissionMs ??= performance.now() - admissionStarted;
    if (this.deviceEpoch !== epoch || this._publications.get(owner.scene) !== owner)
      throw new Error("Device/source epoch changed during preparation");
    const publish = this._publicationTail.then(async () => {
      if (
        this._publications.get(owner.scene) !== owner ||
        owner.scene.disposed ||
        this._destroyed ||
        this._deviceLost
      ) {
        throw new Error("Scene was withdrawn before publication");
      }
      const encoding = {};
        let command: GPUCommandContext | undefined;
      let publicationSuperseded: (() => boolean) | undefined;
      try {
        const buildStarted = performance.now();
        const candidate = await owner.build(() => this._frame_count, this._budgetedStartupScenes.has(owner.scene));
        this.startup.publicationBuildMs ??= performance.now() - buildStarted;
        publicationSuperseded = candidate.isSuperseded;
        if (this.deviceEpoch !== epoch || this._publications.get(owner.scene) !== owner) {
          throw new Error("Device/source epoch changed during publication construction");
        }
        if (candidate.source.count === 0) {
          // A failed initial Product may withdraw its provisional part after
          // metadataReady. It must reject preparation, not publish an empty
          // world as if the authored scene had no geometry.
          await owner.whenContentReady();
          if (!candidate.isCurrent()) return false;
          if (!frameOwned) this._publicationEncoding = encoding;
          await this.withdrawScene(owner.scene, frameOwned, candidate.isCurrent);
          candidate.commitEmpty(Promise.resolve());
          return true;
        }
        const transparent = candidate.source.materials.some(
          (material) => materialCoverageMode(material) === "transparent"
        );
        // Geometry and VSM programs do not consume material bindings or image
        // pixels. Compile them while texture products and native material
        // programs are still preparing instead of serializing them at the
        // first-frame readiness gate.
        const previous = this._graphics.render_world.runtime(owner.scene);
        // M1 Cold-Start Optimization: when all scene materials are standard Uber materials
        // (no bespoke custom AppearanceGraph definitions), the full deferred Uber PSO family
        // collapses to <= 4 compact pipelines that compile faster directly in 1 wave than
        // compiling a throwaway forward-lit bootstrap wave + waiting for first submit + Wave 2.
        const hasCustomAppearanceGraphs = candidate.source.materials.some(
          (material) => material.appearance_definition !== undefined
        );
        const bootstrapFirstFrame =
          hasCustomAppearanceGraphs &&
          frameOwned &&
          admission !== undefined &&
          !previous &&
          this._environmentRuntime !== null &&
          owner.scene.physical_environment.source === "physical" &&
          this._render_debug_view === RenderDebugViewValue.None &&
          this._graphics.diagnosticExperiment.nativeCostSlice === undefined;
        const geometryPipelinePreparation = this.prepareVirtualGeometryPipelines(
          {
            product: candidate.source.count > 0,
            hierarchyMaxDepth: candidate.source.hierarchyMaxDepth
          },
          {
            transparent: !bootstrapFirstFrame && transparent,
            media: !bootstrapFirstFrame && owner.scene.volumetrics.enabled
          },
          bootstrapFirstFrame
        );
        void geometryPipelinePreparation.catch(() => undefined);
        if (
          !bootstrapFirstFrame &&
          this._screenSpaceReflectionsSettings.enabled &&
          this._screenSpaceReflectionsSettings.strength > 0 &&
          candidate.source.materials.some(
            (material) => !material.is_unlit && materialCoverageMode(material) !== "transparent"
          )
        ) {
          this.startReflectionPreparation(this._defaultViewState, owner.scene);
        }
        // Start heaviest downstream fixed-function shaders (SolidGlassRefraction & NativeTSR) while
        // texture products and native material lowering run so they overlap rather than forming a tail.
        if (!bootstrapFirstFrame) {
          const hasRefractive = candidate.source.materials.some((material) => material.transmission_factor > 0);
          if (hasRefractive) {
            PipelineCompilationQueue.forDevice(this.device).withScope(
              {
                caller: "RendererCore.preparePublication",
                phase: "prewarm",
                dependencies: this.initialPreparationJobIds
              },
              () => {
                void this._defaultViewState.solidGlassRefraction.prepareSharedTransport().catch(() => undefined);
                void this._defaultViewState.refractiveCaustics.prepare(undefined,false,false,captureSceneFieldCandidate()).catch(() => undefined);
              }
            );
          }
          if (this.fsr3_enabled) {
            PipelineCompilationQueue.forDevice(this.device).withScope(
              {
                caller: "RendererCore.preparePublication",
                phase: "prewarm",
                dependencies: this.initialPreparationJobIds
              },
              () => {
                void this._defaultViewState.nativeTaa
                  .preparePipelines(this.resolutionScale < 1)
                  .catch(() => undefined);
              }
            );
          }
        }
        const textureStarted = performance.now();
        await this.prepareTextureProducts(candidate.source.materials);
        this.startup.textureProductsMs ??= performance.now() - textureStarted;
        if (this.deviceEpoch !== epoch || this._publications.get(owner.scene) !== owner)
          throw new Error("Device/source epoch changed during material preparation");
            command = GPUCommandContext.create(this._graphics, "Renderer/world publication");
        this.publicationCommand = command;
        const handle = this._graphics.render_world.stagePublication(
          owner.scene,
          candidate.source,
          () => content.products.bindings(),
          candidate.retained,
          () => this._frame_count,
          command,
          !frameOwned && previous?.nativeMaterials?.committedBootstrapShading === true
        );
        const nativeStarted = performance.now();
        const nativeReady = this.prepareNativeScenePipelines(
          handle,
          command,
          owner.scene.physical_environment.weather.snapshot().enabled,
          candidate.source.materials.some((material) => !material.is_unlit) &&
            this.sceneHasDirectLights(owner.scene),
          bootstrapFirstFrame,
          owner.scene.volumetrics.enabled
        );
        void nativeReady.catch(() => undefined);
        const contentReady = this.waitForPublicationContent(owner, epoch, frameOwned);
        void contentReady.catch(() => undefined);
        const staged = this._graphics.render_world.previewStagedRuntime(handle);
        try {
          // Material lowering may yield CPU slices while the committed world
          // renders. Bin/profile consumers require its complete immutable
          // publication; Product activation continues independently in parallel.
          await nativeReady;
          this.startup.nativeMaterialsMs ??= performance.now() - nativeStarted;
          this._visibilityFeature.validatePublication(
            staged,
            this._initializationConfig?.frameGeometry?.maxBytes === undefined
              ? undefined
              : { maxBytes: this._initializationConfig.frameGeometry.maxBytes }
          );
          if (!staged.nativeMaterials!.bootstrapShading && this.initialReflectionProfile(staged.materials) !== "off") {
            this.startReflectionPreparation(this._defaultViewState, owner.scene);
          }
          const states = [...this.viewStates].filter(([view]) => view.scene === owner.scene).map(([, state]) => state);
          if (!states.length) {
            states.push(this._defaultViewState);
          }
          if (previous && frameOwned) {
            await Promise.all(states.map((state) => this.waitForScenePipelines(staged, owner.scene, state)));
          } else {
            for (const state of states) {
              this.canPreparePipelines(staged, owner.scene, state);
            }
          }
        } catch (error) {
          await Promise.allSettled([nativeReady, contentReady]);
          throw error;
        }
        // Only binding-independent compilers start before Product activation.
        // Instance/GPU geometry ownership is attached at the final commit.
        const results = await Promise.allSettled([
          nativeReady,
          contentReady,
          geometryPipelinePreparation
        ]);
        if (this._publications.get(owner.scene) !== owner || owner.scene.disposed)
          throw new Error("Scene was withdrawn during publication");
        if (!candidate.isCurrent()) {
          command.abort(new Error("Authoring changed during world preparation"));
          return false;
        }
        for (const result of results) if (result.status === "rejected") throw result.reason;
        // Instance mutation and submit are synchronous. Before this boundary
        // frames keep using committed ownership, never the staged candidate.
        if (!frameOwned) this._publicationEncoding = encoding;
            const completion = command.gpuDone;
        // GI keeps its world store across publications; it recaptures sources.
        const retirement = completion;
        void retirement.catch(() => undefined);
        candidate.commit(command, retirement);
        if (previous) {
          this._visibilityFeature.publicationChanged(previous, command);
          if (previous.nativeMaterials !== staged.nativeMaterials) {
            this._vsmAtlasRaster?.release(previous, command);
          }
          this._localVsmPass?.releaseForRuntime(previous, command);
        }
        if (!frameOwned) command.finish();
        else
          await this._frameCoordinator.enqueueTransaction(
            command,
            () =>
              this.deviceEpoch === epoch &&
              this._publications.get(owner.scene) === owner &&
              candidate.isCurrent(),
            owner.signal
          );
        if (this._publicationEncoding === encoding) {
          this._publicationEncoding = null;
        }
        // Cold publications are serialized through their complete reader fence.
        // Repeated unload/reload cannot accumulate unbounded candidate owners.
        await retirement;
        if (!this._sceneRefinement.has(owner.scene) && content.streaming)
          this._sceneRefinement.set(owner.scene, new SceneRefinement());
        return true;
      } catch (error) {
        if (command && !command.closed) command.abort(error);
        if (
          !command?.wasSubmitted &&
          (publicationSuperseded?.() ||
            (error instanceof ScenePublicationSupersededError && error.isSuperseded())) &&
          this.deviceEpoch === epoch &&
          this._publications.get(owner.scene) === owner &&
          !owner.scene.disposed &&
          !this._destroyed &&
          !this._deviceLost
        )
          return false;
        if (command?.wasSubmitted && this.deviceEpoch === epoch) this._deviceLost = true;
        owner.fail(error, command?.wasSubmitted ? command.gpuDone : Promise.resolve());
        throw error;
      } finally {
        if (this.publicationCommand === command) this.publicationCommand = undefined;
        if (this._publicationEncoding === encoding) this._publicationEncoding = null;
      }
    });
    this._publicationTail = publish.then(
      () => undefined,
      () => undefined
    );
    if (!(await publish)) {
      await this._graphics.texture_residency_if_created?.virtualTextures?.awaitPendingRetirements();
      await this.preparePublication(owner, preload, frameOwned, admission, maxModels);
    }
  }

  private async prepareContentCapacity(
    epoch: number,
    frameOwned = false,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    if (this._destroyed || this._deviceLost || this.deviceEpoch !== epoch) {
      throw new Error("Device changed during content admission");
    }
    if (frameOwned) {
      // Ordinary frame maintenance is the sole capacity encoder. Await its
      // submission receipt without creating a geometry command or empty submit.
      await this._frameCoordinator.enqueueDeferredTransaction(
        () => undefined,
        () => !this._destroyed && !this._deviceLost && this.deviceEpoch === epoch,
        signal
      );
      return;
    }
    const command = GPUCommandContext.create(this._graphics, "Renderer/content capacity");
    try {
      GeometryProductBytePool.prepareDeviceFrame(this.device, command);
      command.finish();
      // Retired banks return their budget at this fence. Retrying while that
      // credit is pending would submit repeatedly and starve completion events.
      await command.gpuDone;
    } catch (error) {
      if (!command.closed) command.abort(error);
      throw error;
    }
  }

  private async waitForPublicationContent(
    owner: ScenePublication,
    epoch: number,
    frameOwned: boolean
  ): Promise<void> {
    await this.serviceContentCapacityUntil(
      owner.whenContentReady(),
      () => this.prepareContentCapacity(epoch, frameOwned, owner.signal),
      owner.signal
    );
  }

  /** Cold preparation sleeps until real capacity demand or content completion.
   * It never polls all Products or spins a millisecond timer while IO is pending. */
  private async serviceContentCapacityUntil(
    ready: Promise<void>,
    service: () => Promise<void>,
    signal?: AbortSignal
  ): Promise<void> {
    const content = this._modelResidency!;
    signal?.throwIfAborted();
    let settled = false;
    let abort!: () => void;
    const canceled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal!.reason);
    });
    signal?.addEventListener("abort", abort, { once: true });
    const completed = Promise.race([ready, canceled]).finally(() => {
      settled = true;
      signal?.removeEventListener("abort", abort);
    });
    void completed.catch(() => {});
    while (!settled) {
      let wake!: () => void;
      const requested = new Promise<void>((resolve) => {
        wake = resolve;
      });
      const unsubscribe = content.capacityRequested.subscribe(wake);
      try {
        if (content.capacityPending || GeometryProductBytePool.capacityPending(this.device)) await service();
        else await Promise.race([requested, completed]);
      } finally {
        unsubscribe();
      }
    }
    await completed;
  }
  sourcePublicationEvidence() {
    const content = this._modelResidency?.evidence();
    return content
      ? {
          ...content,
          worlds: [...this._publications.values()].map((publication) => ({
            ...publication.modelDirectory.evidence(),
            // A rejected world
            // replacement remains drawable, but must expose its latched error.
            error: publication.error instanceof Error
              ? publication.error.message
              : (publication.error ?? null),
            preparation: this.scenePreparation(publication.scene).status,
            pendingModels: publication.pendingModels,
            preparing: publication.preparing,
            dirty: publication.dirty
          }))
        }
      : null;
  }
  scenePreparation(
    scene: Scene
  ): Readonly<{ status: "pending" | "ready" | "error" | "absent"; error?: unknown }> {
    const publication = this._publications.get(scene);
    if (!publication) return { status: "absent" };
    if (publication.error !== undefined) return { status: "error", error: publication.error };
    return {
      status: this._preparingScenes.has(scene) || publication.pendingModels > 0 ? "pending" : "ready"
    };
  }
  private readonly _streamingCameraMatrices = new Map<View, Float32Array>();
  private readonly _sceneRefinement = new Map<Scene, SceneRefinement>();
  private readonly _rendererConfig: RendererConfig;
  private _initializationConfig: RendererConfig | null = null;
  private _ambientOcclusionSettings = AMBIENT_OCCLUSION_DEFAULT_SETTINGS;
  private _ambientOcclusionKey = ambientOcclusionContentKey(AMBIENT_OCCLUSION_DEFAULT_SETTINGS);
  private _capabilities: RendererCapabilities | null = null;
  private _adapterInfo: BenchmarkAdapterIdentity | null = null;
  private _frame_count = 0;
  private _lastFrameDeferral: "none" | "gpu-completion" | "publication-ready" | "device-unavailable" = "none";
  private _completionDeferredTicks = 0;
  private _publicationDeferredTicks = 0;
  // Private passive source qualification for a real admission deferral.
  // Never an optical completion receipt or replacement for the current lease.
  private _lastPublicationGate:Readonly<Record<string,unknown>>|null=null;
  private _lastGovernorPreflightFrame = -1;
  private _opticalQualificationReadbackEnabled = false;
  private _pendingOpticalQualification: Promise<Renderer["_lastOpticalQualification"]> = Promise.resolve(null);
  get opticalQualificationReadbackEnabled(): boolean {
    return this._opticalQualificationReadbackEnabled;
  }
  armOpticalQualificationReadback(enabled: boolean): void {
    this._opticalQualificationReadbackEnabled = Boolean(enabled);
  }
  awaitLastOpticalQualification(): Promise<Renderer["_lastOpticalQualification"]> {
    return this._pendingOpticalQualification;
  }
  /** Lightweight per-command optical qualification summary (zero GPU readbacks
   * in ordinary frames unless startup certification or explicit proof readback
   * is active). Combines startup/runtime optical domain states and secondary
   * transport task/sample receipts for the latest encoded command. */
  private _lastOpticalQualification: Readonly<{
    readonly commandId: number;
    readonly frameIndex: number;
    readonly gpuQualified: boolean;
    readonly opticalComplete: boolean | null;
    readonly opticalReasons: readonly string[] | null;
    readonly caustics: import("../lighting/RefractiveCausticsPass.js").RefractiveCausticsEncodeResult | null;
    readonly giGapStats: Readonly<{
      readonly commandId: number;
      readonly unresolvedGapPixels: number;
      readonly provisionalFillPixels: number;
      readonly provisionalFillAllowed: boolean;
    }> | null;
    readonly secondaryAdmission: import("../gi/SecondaryTransport.js").SecondaryAdmissionDecision | null;
    readonly secondaryDomains: Readonly<Partial<Record<import("../gi/SecondaryTransport.js").SecondaryTransportDomain, import("../gi/SecondaryTransport.js").SecondaryDomainTaskReceipt>>>;
    readonly startupDomainQualifications: import("../program/StartupOpticalReceipt.js").OpticalFrameVerdict["domainQualifications"] | null;
  }> | null = null;
  get lastOpticalQualification() {
    return this._lastOpticalQualification;
  }
  private _width = 1;
  private _height = 1;
  private _output_resolution = new Vec2(1, 1);
  private _render_resolution = new Vec2(1, 1);
  private _format: GPUTextureFormat = "bgra8unorm";
  private _displayProfile: "sdr" | "hdr" = "sdr";
  private readonly texturePreparationStats = {
    activeBatches: 0,
    completedBatches: 0,
    cookedTasks: 0,
    wallMs: 0,
    decodeMs: 0,
    encodeMs: 0,
    failure: null as string | null
  };
  private readonly texturePreparationStarts = new Set<{ started: number }>();

  /** Cold-work observation only. Batch wall times may overlap; no GPU work or
   * codec settings change. Failure and completed-task totals survive release. */
  texturePreparationEvidence() {
    return Object.freeze({
      ...this.texturePreparationStats,
      activeElapsedMs: [...this.texturePreparationStarts].reduce(
        (sum, batch) => sum + performance.now() - batch.started,
        0
      )
    });
  }

  private async prepareTextureProducts(
    materials: readonly StandardMaterial[],
    signal?: AbortSignal
  ): Promise<void> {
    const epoch = this.deviceEpoch;
    const combined = signal
      ? AbortSignal.any([signal, this.texturePreparationAbort.signal])
      : this.texturePreparationAbort.signal;
    const started = performance.now();
    const preparationJob = this.devtools.beginObservedJob("Renderer", "texture-prepare");
    const batch = { started };
    this.texturePreparationStarts.add(batch);
    this.texturePreparationStats.activeBatches++;
    try {
      const imagesReady = prepareMaterialTextureProducts(materials, combined, (evidence) => {
        this.texturePreparationStats.cookedTasks++;
        this.texturePreparationStats.decodeMs += evidence.decodeMs;
        this.texturePreparationStats.encodeMs += evidence.encodeMs;
        if (epoch === this.deviceEpoch && !this._deviceLost && !this._destroyed) {
          this._instrumentation.observations.facts("TexturePreparation", null, {
            "texture.decodeMs": evidence.decodeMs,
            "texture.encodeMs": evidence.encodeMs
          });
        }
      });
      await Promise.all([
        imagesReady,
        ...(materials.some((material) => compileCanonicalMaterial(material).appearance.samples.length > 0)
          ? [this._graphics.texture_residency.prepare()]
          : [])
      ]);
      if (this._destroyed || this._deviceLost || epoch !== this.deviceEpoch) {
        throw new Error("Texture preparation belongs to an expired Renderer device");
      }
      this.texturePreparationStats.completedBatches++;
      this.devtools.endObservedJob(preparationJob, "succeeded");
    } catch (error) {
      this.devtools.endObservedJob(
        preparationJob,
        combined.aborted ? "cancelled" : "failed",
        error instanceof Error ? error.message : String(error)
      );
      this.texturePreparationStats.failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.texturePreparationStats.wallMs += performance.now() - started;
      this.texturePreparationStats.activeBatches--;
      this.texturePreparationStarts.delete(batch);
    }
  }
  private imagePreparationTail: Promise<void> = Promise.resolve();
  private publicationCommand: GPUCommandContext | undefined;
  private imagePreparationCommand: GPUCommandContext | undefined;
  private imagePreparationCount = 0;

  private async drainImagePreparation(): Promise<void> {
    const command = this.imagePreparationCommand;
    this.imagePreparationCommand = undefined;
    this.imagePreparationCount = 0;
    if (!command) return;
    try {
      command.finish();
      await command.gpuDone;
    } catch (error) {
      if (!command.closed) command.abort(error);
      throw error;
    }
  }

  /** Hidden scene work is serialized here, not privately submitted by a resource
   * owner. The fence releases scratch before the next bounded image batch. */
  private recordImageBatch = (
    record: (
      command: import("../../gpu/ImageTextureTranscoder.js").ImageRecordCommand
    ) => "recorded" | "needs-drain" | void
  ): Promise<void> => {
    const epoch = this.deviceEpoch;
    const uploadJob = this.devtools.beginObservedJob("Renderer", "image-bootstrap-record", null, true);
    const ready = this.imagePreparationTail.then(async () => {
      this.devtools.startObservedJob(uploadJob);
      if (this._destroyed || this._deviceLost || this.deviceEpoch !== epoch) {
        this.devtools.endObservedJob(uploadJob, "cancelled", "Renderer device unavailable");
        throw new Error("Image preparation belongs to an expired Renderer device");
      }
      let command: GPUCommandContext | undefined;
      try {
        command = this.imagePreparationCommand ??= GPUCommandContext.create(
          this._graphics,
          "Renderer/hidden-image-batch"
        );
        if (record(command) === "needs-drain") {
          if (this.imagePreparationCount === 0) {
            throw new RangeError("Image cannot fit an empty preparation batch");
          }
          await this.drainImagePreparation();
          if (this._destroyed || this._deviceLost || this.deviceEpoch !== epoch) {
            throw new Error("Image preparation belongs to an expired Renderer device");
          }
          command = this.imagePreparationCommand = GPUCommandContext.create(
            this._graphics,
            "Renderer/hidden-image-batch"
          );
          if (record(command) === "needs-drain") {
            throw new RangeError("Image cannot fit an empty preparation batch");
          }
        }
        this.imagePreparationCount++;
        if (this.imagePreparationCount >= 16) await this.drainImagePreparation();
        this.devtools.endObservedJob(uploadJob, "succeeded");
      } catch (error) {
        this.devtools.endObservedJob(
          uploadJob,
          "failed",
          error instanceof Error ? error.message : String(error)
        );
        if (command && !command.closed) {
          command.abort(error);
        }
        if (this.deviceEpoch === epoch) {
          this.imagePreparationCommand = undefined;
          this.imagePreparationCount = 0;
        }
        throw error;
      }
    });
    // Failure is returned to its scene transaction; unrelated queued scenes may retry.
    this.imagePreparationTail = ready.then(
      () => undefined,
      () => undefined
    );
    return ready;
  };
  private _deviceLost = false;
  private _destroyed = false;
  private texturePreparationAbort = new AbortController();
  private _explicitlyDestroyed = false;
  private _ownsDevice = false;
  private _recoveryPromise: Promise<Renderer> | null = null;
  private _recoveryAttempts = 0;
  private _geometryStreamingError: string | null = null;
  private _recoveryScenes: readonly Scene[] | null = null;
  private readonly recoveryContentRetains: (() => void)[] = [];
  /** Last completed streaming frame whose publication volume was recorded, so
   * persistent `lastPoll` evidence is not re-counted on every render frame. No GPU
   * frame-time source is wired into streaming pressure today; do not present an
   * always-zero value as live GPU pressure. */
  private _vsm: VsmResources | null = null;
  private _vsmCapabilities: VsmCapabilities | null = null;
  private _vsmRequest: VsmResourceBudget | undefined;
  private _reflectionMemory: SssrMemorySettings | undefined;
  private _vsmDepthBounds!: VsmDepthBoundsPass;
  private _vsmReceiverDemand!: VsmReceiverDemandPass;
  private _vsmAllocatePages!: VsmAllocatePagesPass;
  private _vsmAtlasRaster!: VsmAtlasRasterPass;
  private _vsmInvalidation!: VsmInvalidationPass;
  private readonly _localVsmDirector = new LocalVsmDirector();
  private _localVsmPass!: LocalVsmPass;
  private _lastLocalVsmPlan: LocalVsmFramePlan | null = null;

  private _vsmSettings: Readonly<VsmSettings> = VSM_DEFAULT_SETTINGS;
  private _shadowVisibilityEnabled = true;
  private _render_debug_view: RenderDebugView = RenderDebugViewValue.None;
  private _lastFrameGraph: Readonly<{
    cacheKey: string;
    compiled: CompiledFrameGraph;
    program: Pick<FrameProgram, "products" | "facts" | "stages" | "bindingRoles">;
  }> | null = null;
  private readonly _graphCache = new CompiledFrameGraphCache(8);
  private readonly _programCache = new FrameProgramCache(8);
  private _vtPrevKey = "";
  private readonly _vtPrevVp = new Float64Array(16);
  private _vtHasPrevVp = false;
  private _hotSwapEpoch = 0;
  protected deviceEpoch = 1;
  // Default 1.0 px sub-pixel VG SSE matches quality/balanced presets and LOD0 CWBVH-8 / LocalVsm shadow geometry.
  packed_visibility_sse_threshold = 1;
  /**
   * Multiplier on packed_visibility_sse_threshold while the camera moves
   * (review 10.17 P3): fewer clusters to traverse, emit and raster, and fewer
   * fine pages requested, while detail cannot be resolved anyway. 1 disables it.
   * Held for packed_visibility_motion_hold_ms after the last movement so the
   * selection does not flip on every input gap.
   */
  packed_visibility_motion_sse_scale = 2;
  packed_visibility_motion_hold_ms = 250;
  /** Linear decay window (ms) after motion hold so LOD smoothly returns to steady SSE without a hard snap cliff. */
  packed_visibility_motion_decay_ms = 150;
  /** Conservative radial periphery SSE boost packed into EEngineHierarchyView.camera_position.w (0 disables). */
  packed_visibility_periphery_sse_boost = 0;
  private _qualityPreset: RenderQuality | undefined = undefined;
  get quality_preset(): RenderQuality | undefined {
    return this._qualityPreset;
  }
  /**
   * SSE multiplier that grows while the main view keeps overflowing its packet
   * triangle payload or traversal queues, and decays once it stops (review
   * 10.19, 10.20). Overflow drops work for that frame; a coarser next frame
   * restores headroom.
   */
  packed_visibility_overflow_sse_max = 8;
  private _geometryOverflowScale = 1;
  private _geometryOverflowSerial = 0;
  private _geometryOverflowFrame = -1;
  private readonly _geometryLastMovedAt = new Map<View, number>();
  private readonly _geometryMotionIntensity = new WeakMap<View, number>();
  /** Showcase/debug hosts can disable subpixel jitter while inspecting geometry. */
  private _temporalJitterEnabled = true;
  get temporal_jitter_enabled(): boolean {
    return this._temporalJitterEnabled;
  }
  set temporal_jitter_enabled(enabled: boolean) {
    if (this._temporalJitterEnabled === enabled) {
      return;
    }
    this._temporalJitterEnabled = enabled;
    for (const state of new Set([this._defaultViewState, ...this.viewStates.values()])) {
      state?.invalidate();
    }
  }
  get temporalJitterActive(): boolean {
    return (
      this.fsr3_enabled &&
      this.temporal_jitter_enabled &&
      (this._render_debug_view === RenderDebugViewValue.None ||
        this._render_debug_view === RenderDebugViewValue.AmbientOcclusionTemporal ||
        this._render_debug_view === RenderDebugViewValue.Velocity ||
        this._render_debug_view === RenderDebugViewValue.HistoryValidity ||
        this._render_debug_view === RenderDebugViewValue.Reactive)
    );
  }
  packed_visibility_hzb_enabled = true;
  /** Diagnostic host override. Disabling freezes the last committed clear-sky
   * IBL probe; cloud IBL, camera, visibility, VSM and temporal processing
   * continue. Enabling resumes the normal key path on the next frame. */
  get physical_clear_sky_ibl_updates_enabled(): boolean {
    return this._physicalClearSkyIblUpdatesEnabled;
  }
  set physical_clear_sky_ibl_updates_enabled(enabled: boolean) {
    if (this._physicalClearSkyIblUpdatesEnabled === enabled) {
      return;
    }
    this._physicalClearSkyIblUpdatesEnabled = enabled;
    for (const runtime of this.physicalEnvironmentRuntimes()) {
      runtime.clearSkyIblUpdatesEnabled = enabled;
    }
    if (enabled) {
      this.invalidateTemporalHistory();
    }
  }
  get physical_clear_sky_probe_spacing_meters(): readonly [number, number] {
    return [
      this._physicalClearSkyProbeHorizontalStepMeters,
      this._physicalClearSkyProbeVerticalStepMeters
    ];
  }
  setPhysicalClearSkyProbeSpacingMeters(
    horizontalStepMeters: number,
    verticalStepMeters: number
  ): void {
    validateClearSkyProbeSpacingMeters(horizontalStepMeters, verticalStepMeters);
    if (
      this._physicalClearSkyProbeHorizontalStepMeters === horizontalStepMeters &&
      this._physicalClearSkyProbeVerticalStepMeters === verticalStepMeters
    ) {
      return;
    }
    this._physicalClearSkyProbeHorizontalStepMeters = horizontalStepMeters;
    this._physicalClearSkyProbeVerticalStepMeters = verticalStepMeters;
    for (const runtime of this.physicalEnvironmentRuntimes()) {
      runtime.setClearSkyProbeSpacingMeters(horizontalStepMeters, verticalStepMeters);
    }
    this.invalidateTemporalHistory();
  }
  private physicalEnvironmentRuntimes(): Set<PhysicalEnvironmentRuntime> {
    const runtimes = new Set<PhysicalEnvironmentRuntime>();
    if (this._environmentRuntime) {
      runtimes.add(this._environmentRuntime);
    }
    for (const world of this.worldStates.values()) {
      if (world.physical) {
        runtimes.add(world.physical);
      }
    }
    return runtimes;
  }
  /** Perf-host diagnostic profile; production keeps both post stages enabled. */
  private _fsr3Enabled = true;
  get fsr3_enabled(): boolean {
    return this._fsr3Enabled;
  }
  set fsr3_enabled(enabled: boolean) {
    if (this._fsr3Enabled === enabled) {
      return;
    }
    this._fsr3Enabled = enabled;
    // Normal reconstruction always resumes with jitter. The separate jitter
    // switch is an explicit diagnostic override, not persistent off-state.
    if (enabled) {
      this._temporalJitterEnabled = true;
    }
    for (const state of new Set([this._defaultViewState, ...this.viewStates.values()])) {
      state?.invalidate();
    }
  }
  bloom_enabled = true;
  private _lensFlareSettings: Readonly<LensFlareSettings> = DEFAULT_LENS_FLARE_SETTINGS;
  get lens_flare_enabled(): boolean {
    return this._lensFlareSettings.enabled;
  }
  set lens_flare_enabled(enabled: boolean) {
    this.setLensFlare({ enabled });
  }
  get lensFlare(): Readonly<LensFlareSettings> {
    return this._lensFlareSettings;
  }
  setLensFlare(update: Partial<LensFlareSettings>): Readonly<LensFlareSettings> {
    this._lensFlareSettings = normalizeLensFlareSettings(this._lensFlareSettings, update);
    this._bloom?.setLensFlare(this._lensFlareSettings);
    return this._lensFlareSettings;
  }
  /** Diagnostic counter sampling; the normal production frame keeps shader atomics off. */
  packed_visibility_current_hzb_late_recheck_enabled = true;
  /** Actual submitted Renderer frame count.
   * Not a GPU-completion or presentation signal; observers must not throw. */
  onFrameFinished = new ChangeSignal<number>();
  private readonly frameAvailable = new ChangeSignal();

  constructor(config: RendererConfig = {}) {
    this._rendererConfig = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, config);
    validateRendererConfig(this._rendererConfig);
    this._instrumentation = new RendererInstrumentation(this._rendererConfig.devtoolsBudget);
    this.setGlobalIlluminationSettings(this._rendererConfig.globalIllumination ?? {});
    this.setAmbientOcclusionSettings(this._rendererConfig.ambientOcclusion ?? {});
    this.setScreenSpaceReflectionsSettings(this._rendererConfig.screenSpaceReflections ?? {});
    if (this._rendererConfig.vsm !== undefined) {
      this._vsmSettings = resolveVsmSettings(this._vsmSettings, this._rendererConfig.vsm);
    }
    if (this._rendererConfig.bloom !== undefined) {
      this.bloom_enabled = this._rendererConfig.bloom;
    }
    if (this._rendererConfig.toneMapping !== undefined) {
      this._displayToneMapping = this._rendererConfig.toneMapping;
      this._displayToneMappingExplicit = true;
    }
    if (this._rendererConfig.postProcess !== undefined) {
      this._postProcessDefaults =
        this._rendererConfig.toneMapping !== undefined &&
        this._rendererConfig.postProcess.colorGrading?.toneMapping === undefined
          ? Object.freeze({
              ...this._rendererConfig.postProcess,
              colorGrading: Object.freeze({
                ...this._rendererConfig.postProcess.colorGrading,
                toneMapping: this._rendererConfig.toneMapping
              })
            })
          : this._rendererConfig.postProcess;
    }
    if (this._rendererConfig.preset === "minimal") {
      this.bloom_enabled = this._rendererConfig.bloom ?? false;
      this.temporal_jitter_enabled = false;
      this.fsr3_enabled = false;
    }
    if (this._rendererConfig.quality !== undefined) {
      this.applyQualityPresetValues(this._rendererConfig.quality, this._rendererConfig.renderScale);
    }
  }
  /** @internal Device ownership and mutation belong to the production runtime. */
  get graphics(): GraphicsContext {
    return this._graphics;
  }
  private _devtoolsPort: RendererDevToolsPort | null = null;
  private readonly _ecpAutoAttach = shouldAutoAttachAgentBridge();
  get devtoolsPort() {
    return (this._devtoolsPort ??= new RendererDevToolsPort(this)).port;
  }
  /** @internal Applications use the controlled devtoolsPort, not the mutable store. */
  get devtools() {
    return this._instrumentation.runtime;
  }
  get deviceLost(): boolean {
    return this._deviceLost;
  }
  private diagnosticFailure: string | null = null;
  get devtoolsFailure(): string | null {
    return this.diagnosticFailure;
  }
  get frame_count(): number {
    return this._frame_count;
  }
  get canvas(): HTMLCanvasElement | OffscreenCanvas | undefined {
    return this.context?.canvas;
  }
  get capabilities(): RendererCapabilities {
    if (this._capabilities === null) throw new Error("Renderer must be initialized");
    return this._capabilities;
  }
  get adapter_info(): BenchmarkAdapterIdentity | null {
    return this._adapterInfo;
  }
  get displayProfile(): "sdr" | "hdr" {
    return this._displayProfile;
  }
  get vsmCapabilities() {
    return this._vsm?.capabilities ?? this._vsmCapabilities ?? null;
  }
  get screenSpaceReflectionsSettings(): Readonly<ScreenSpaceReflectionsSettings> {
    return this._screenSpaceReflectionsSettings;
  }
  /** Atomic desired settings; the next admitted frame owns reset and publication.
   * Disabling immediately retires active SSSR resources behind each view's last fence. */
  setScreenSpaceReflectionsSettings(patch: Partial<ScreenSpaceReflectionsSettings>): void {
    this._screenSpaceReflectionsSettings = resolveScreenSpaceReflectionsSettings(
      this._screenSpaceReflectionsSettings,
      patch
    );
    if (!this._screenSpaceReflectionsSettings.enabled) {
      let allDeferred = true;
      for (const state of new Set([this._defaultViewState, ...this.viewStates.values()])) {
        if (!state) continue;
        // Keep a warm view's live reflection runtime until `reflections=off` PSOs finish compiling
        // asynchronously (zero-freeze hot-toggle); `renderFrame` retires it immediately to 0 B on switch.
        if (state.lastReadyHotToggles?.reflectionEnabled && state.reflection !== null) {
          continue;
        }
        allDeferred = false;
        this.retireReflections(state.lastFence, state);
        state.reflectionReady = null;
        state.reflectionInitialization++;
      }
      if (!allDeferred) {
        this._sssrDebug?.releaseBindings();
      }
    }
  }
  get screenSpaceReflectionDebugLobe(): 0 | 1 {
    return this._reflectionDebugLobe;
  }
  set screenSpaceReflectionDebugLobe(value: 0 | 1) {
    if (value !== 0 && value !== 1) throw new RangeError("Reflection debug lobe must be base(0) or coat(1)");
    this._reflectionDebugLobe = value;
  }
  get ambientOcclusionSettings(): Readonly<AmbientOcclusionSettings> {
    return this._ambientOcclusionSettings;
  }
  /** Updates desired state atomically. GPU work and color reset belong to the
   * next frame transaction, so edits before initialization/while deferred are safe. */
  setAmbientOcclusionSettings(patch: Partial<AmbientOcclusionSettings>): void {
    const next = resolveAmbientOcclusionSettings(this._ambientOcclusionSettings, patch);
    if (next === this._ambientOcclusionSettings) {
      return;
    }
    this._ambientOcclusionSettings = next;
    this._ambientOcclusionKey = ambientOcclusionContentKey(next);
  }
  /** Immutable tuning snapshot. Invalid values throw before changing live state. */
  get vsmSettings(): Readonly<VsmSettings> {
    return this._vsmSettings;
  }

  /** Live Local Light VSM stats (resident buffer bytes, active light/face counts, GPU diagnostics buffer). */
  get localVsmStats(): Readonly<{
    active: boolean;
    lightCount: number;
    faceCount: number;
    allocatedBytes: number;
    diagnosticsBuffer: GPUBuffer | null;
  }> {
    const plan = this._lastLocalVsmPlan;
    const allocatedBytes = this._localVsmPass?.resources.allocatedBytes ?? 0;
    const diagnosticsBuffer =
      this._localVsmPass?.resources.isAllocated ? this._localVsmPass.resources.getBuffer("diagnostics") : null;
    return {
      active: Boolean(plan?.active),
      lightCount: plan?.lightCount ?? 0,
      faceCount: plan?.faceCount ?? 0,
      allocatedBytes,
      diagnosticsBuffer
    };
  }
  /** Applies atomically on the next frame; no submit, readback or resource resize. */
  setVsmSettings(patch: Partial<VsmSettings>): void {
    const next = resolveVsmSettings(this._vsmSettings, patch);
    if (
      Object.keys(next).every(
        (key) => next[key as keyof VsmSettings] === this._vsmSettings[key as keyof VsmSettings]
      )
    ) {
      return;
    }
    if (next.shadowLodErrorTexels !== this._vsmSettings.shadowLodErrorTexels) {
      for (const world of this.worldStates.values()) {
        world.generation.invalidate();
      }
    }
    this._vsmSettings = next;
    this.invalidateTemporalHistory();
  }
  /** Schedules a full page rebuild through the normal prepare/commit/abort path. */
  invalidateVsmPages(): void {
    for (const world of this.worldStates.values()) {
      world.generation.invalidate();
    }
    this.invalidateTemporalHistory();
  }
  /** GPU-resident VSM diagnostic locations; never a CPU work-control input. */
  vsmDiagnostics(): VsmDiagnostics | null {
    return (
      (
        this.worldStates.get(this.defaultView?.scene as Scene) ?? this.worldStates.values().next().value
      )?.vsm?.diagnostics() ?? null
    );
  }
  /** GPU VSM pass timings from hardware timestamp queries. Reports null when timestamp-query is unavailable. */

  /** GPU-driven geometry residency evidence for a published Scene. */
  geometryStreamingEvidence(scene: Scene): ReturnType<GeometryPageStreamingRuntimeV1["evidence"]> | null {
    const publication = this._publications.get(scene);
    const shared = this._modelResidency?.streaming;
    if (!publication || !shared) return null;
    // Scheduling/pool pressure is device-shared; membership is world-local.
    return Object.freeze({
      ...shared.evidence(),
      products: Object.freeze(publication.products.map((product) => product.evidence()))
    });
  }

  /**
   * Cheap streaming status for status lines and loading UIs: queued/staged
   * pages of this world and the last terminal error. Unlike
   * geometryStreamingEvidence it scans no residency, heap or page tables,
   * so it is safe to poll while the camera moves.
   */
  geometryStreamingStatus(scene: Scene): Readonly<{ pending: number; staged: number; lastError: string | null }> | null {
    const shared = this._modelResidency?.streaming;
    if (!this._publications.has(scene) || !shared) {
      return null;
    }
    const state = shared.refinementState(undefined, scene);
    return Object.freeze({ pending: state.pending, staged: state.staged, lastError: shared.lastError });
  }

  /** Explicit cold checkpoint; never scans resources in the render loop. Off returns null. */
  observeDevToolsResources(): number | null {
    if (!this.devtools.acceptsObservations || this._deviceLost || this._destroyed) {
      return null;
    }
    const id = this._instrumentation.observations.resources(this._graphics.resource_accounting);
    const textures = this._graphics.texture_residency_if_created;
    if (!textures) {
      return id;
    }
    const value = textures.evidence();
    this._instrumentation.observations.facts("TextureResidency", textures.publicationRevision, {
      "texture.resident": value.residentTextureCount,
      "texture.pending": value.pendingTextureCount,
      "texture.retiring": value.retiringTextureCount,
      "texture.uploadBytes": value.committedUploadBytes
    });
    return id;
  }
  /** Completed-frame progress, not a claim of display scanout or all-asset loading. */
  sceneRefinementEvidence(scene: Scene): ReturnType<SceneRefinement["evidence"]> | null {
    return this._sceneRefinement.get(scene)?.evidence() ?? null;
  }
  /** Whether the committed scene still uses the render-driven startup Surface. */
  sceneUsesBootstrapShading(scene: Scene): boolean {
    return this._graphics?.render_world_if_created?.runtime(scene)?.nativeMaterials?.committedBootstrapShading ?? false;
  }
  whenSceneSettled(scene: Scene, signal?: AbortSignal): ReturnType<SceneRefinement["wait"]> {
    let progress = this._sceneRefinement.get(scene);
    if (!progress && this.releaseAttachments.has(scene)) {
      progress = new SceneRefinement();
      this._sceneRefinement.set(scene, progress);
    }
    if (!progress) {
      return Promise.reject(new Error("Scene has no active refinement observation"));
    }
    return progress.wait(signal);
  }
  /** Drops color/identity temporal history after a diagnostic change or same-camera
   * teleport/cut. Ordinary camera motion is reprojected and must retain history. */
  invalidateTemporalHistory(): void {
    for (const state of new Set([this._defaultViewState, ...this.viewStates.values()])) {
      state?.invalidate();
    }
  }
  /** Awaits any in-flight lazy deferred/shadow PSO compilations (deterministic captures & preset switches). */
  async waitForPendingPipelines(): Promise<void> {
    for (let pass = 0; pass < 4; pass++) {
      const jobs: Promise<unknown>[] = [this.initialPipelinePreparation];
      const nativeScenes = this._graphics?.render_world_if_created?.activeNativeMaterialScenes() ?? [];
      for (const native of nativeScenes) {
        jobs.push(native.waitForPendingRefresh());
      }
      for (const state of new Set([this._defaultViewState, ...this.viewStates.values()])) {
        if (!state) continue;
        jobs.push(state.surface.waitForPendingDeferredPipelines());
        jobs.push(state.fog.waitForPendingPipelines());
        if (state.precipitationOcclusion.allocatedBytes > 0) {
          jobs.push(state.precipitationOcclusion.preparePipelines());
        }
        const readiness = this.scenePipelineReadiness.get(state);
        if (readiness) {
          for (const entry of readiness.values()) {
            if (entry.pending) jobs.push(entry.pending);
          }
        }
      }
      if (this._localVsmPass && !this._localVsmPass.pipelinesReady) {
        jobs.push(this._localVsmPass.preparePipelines());
      }
      await Promise.all(jobs);
    }
  }
  /** Explicit exposure reset. Color/TAA invalidation does not reset metering. */
  resetExposure(view?: View): void {
    const state = view ? this.viewStates.get(view) : this._defaultViewState;
    if (!state) {
      throw new Error("View has not been rendered");
    }
    state.exposure.resetExposure();
  }
  private exposureSettingsPending: Readonly<ExposureSettings> | null = null;
  private autoExposureOverride: boolean | null = null;
  /** Whether automatic GPU exposure metering is currently enabled for the default view. */
  get autoExposureEnabled(): boolean {
    return (
      this._defaultViewState?.exposure.autoExposure ??
      this.autoExposureOverride ??
      this._rendererConfig.autoExposure !== false
    );
  }
  /** Runtime switch between GPU auto-exposure metering and fixed exposure without reloading or reallocating. */
  setAutoExposure(enabled: boolean, fixedExposure?: number): void {
    if (
      fixedExposure !== undefined &&
      (!Number.isFinite(fixedExposure) || fixedExposure < 1e-6 || fixedExposure > 64)
    ) {
      throw new RangeError("fixedExposure must be finite and in [1e-6, 64]");
    }
    const next = Boolean(enabled);
    if (fixedExposure !== undefined) {
      this.defaultFixedExposure = fixedExposure;
    }
    this.autoExposureOverride = next;
    const effectiveFixed = fixedExposure ?? this.fixedExposure;
    if (this._defaultViewState) {
      this._defaultViewState.exposure.setAutoExposure(next, effectiveFixed);
    }
    for (const [view, state] of this.viewStates) {
      if (state === this._defaultViewState) continue;
      if (view.options.fixedExposure === undefined) {
        state.exposure.setAutoExposure(next, effectiveFixed);
      }
    }
    this.invalidateTemporalHistory();
  }
  /** Current HDR metering policy, shared by every View. */
  get exposureSettings(): Readonly<ExposureSettings> {
    return (
      this._defaultViewState?.exposure.settings ??
      this.exposureSettingsPending ??
      resolveExposureSettings(this._rendererConfig.exposure)
    );
  }
  /** Runtime metering-policy patch for every View (used only with autoExposure).
   * The whole patch is validated before any View changes. Takes effect at the
   * next frame without resetting adaptation; no allocation or pipeline change. */
  setExposureSettings(patch: Partial<ExposureSettings>): Readonly<ExposureSettings> {
    const next = resolveExposureSettings(patch, this.exposureSettings);
    for (const state of new Set([this._defaultViewState, ...this.viewStates.values()])) {
      state?.exposure.setSettings(next);
    }
    if (!this._defaultViewState) this.exposureSettingsPending = next;
    return next;
  }
  /** Desired fixed exposure for the default render(scene, camera) view.
   * Available before initialization; O(1), no allocation/readback. This is not
   * the GPU metered exposure or an explicit View's exposure override. */
  get fixedExposure(): number {
    return this.defaultFixedExposure ?? this._rendererConfig.fixedExposure ?? 1;
  }
  setFixedExposure(value: number, view?: View): void {
    if (view) {
      if (!this.ownedViews.has(view)) {
        throw new Error("View is not owned by this Renderer");
      }
      view.configure({ fixedExposure: value });
      return;
    }
    this._defaultViewState.exposure.setFixedExposure(value);
    this.defaultFixedExposure = value;
    if (this.defaultView?.options.fixedExposure !== undefined) {
      this.defaultView.configure({ fixedExposure: value });
    }
  }
  setAuthoredBackgroundSettings(settings: { exposure?: number; blur?: number }): void {
    const exposure = settings.exposure ?? this._authoredBackgroundExposure;
    const blur = settings.blur ?? this._authoredBackgroundBlur;
    if (!Number.isFinite(exposure) || exposure < 0 || exposure > 16) {
      throw new RangeError("Background exposure must be in [0, 16]");
    }
    if (!Number.isFinite(blur) || blur < 0 || blur > 1) {
      throw new RangeError("Background blur must be in [0, 1]");
    }
    this._authoredBackgroundExposure = exposure;
    this._authoredBackgroundBlur = blur;
  }
  setToneMapping(mode: import("../post/PostProcessSettings.js").ToneMappingMode): void {
    this._displayToneMapping = mode;
    this._displayToneMappingExplicit = true;
    for (const present of this.presents.values()) {
      present.setToneMapping(mode);
    }
  }
  get displayToneMapping(): import("../post/PostProcessSettings.js").ToneMappingMode {
    return this._displayToneMapping;
  }
  get displayExposure(): number {
    return this.presentationExposure;
  }
  /** Cold diagnostic access to the latest prepared NativeSurface products. */
  inspectSurfaceProducts() {
    return this._defaultViewState?.surface.lastProducts ?? null;
  }

  /**
   * Cold diagnostic access to live multi-channel GPU products for ECP v2 AOV
   * linear readback and pixel microscope (0 B / 0 Pass when uncalled).
   */
  inspectAuditProducts() {
    const state = this._defaultViewState;
    if (!state) {
      return null;
    }
    const surface = state.surface.lastProducts;
    if (!surface) {
      return null;
    }
    return {
      surface,
      taaHdr: state.nativeTaa.lastOutputTexture,
      preTaaHdr: state.nativeTaa.lastInputTexture,
      seed: {
        identity: state.seed.oracleIdentityTexture(),
        dynamicVelocity: state.seed.oracleSeedTexture(),
        viewBuffer: state.seed.oracleViewBuffer(),
        instanceRevs: state.seed.oracleInstanceRevsBuffer(),
        sourceInstances: this._graphics.render_world.bindings().scene.instances ?? null,
        jitterDelta: state.nativeTaa.submittedJitterDeltaUv()
      },
      sssr: state.reflection?.lastProducts ?? null,
      separateTranslucency: state.transparency.separateCompositeTelemetry,
      multiDomainTerms: this._environmentResolve.lastMultiDomainTerms,
      cardIAllocations: {
        lightShaftsBytes: 0,
        solidGlassBytes: state.solidGlassRefraction.allocatedBytes,
        refractiveCausticsBytes: state.refractiveCaustics.allocatedBytes
      },
      exposureBuffer: state.exposure.lastExposureBuffer,
      aoSettings: this.ambientOcclusionSettings,
      giActive: this._globalIlluminationSettings.enabled,
      internalWidth: state.width,
      internalHeight: state.height,
      outputWidth: state.outputWidth,
      outputHeight: state.outputHeight,
      frameIndex: state.frameCount,
      jitteredProjectionMatrix: state.lastJitteredProjection
    };
  }

  /**
   * Dev-only transactional pass and shader hot-swap (0 cost when uncalled).
   * Pre-compiles and validates candidate passes/shaders inside a WebGPU
   * validation error scope BEFORE replacing live references; failures roll
   * back atomically without touching resident scene geometry or VT textures.
   */
  async hotSwapPasses(
    requests: readonly Readonly<{
      id: string;
      module: Readonly<Record<string, unknown>>;
      exportName?: string;
    }>[]
  ): Promise<{
    readonly ok: boolean;
    readonly rolledBack: boolean;
    readonly results: readonly Readonly<{
      id: string;
      ok: boolean;
      rolledBack: boolean;
      durationMs: number;
      details?: Record<string, unknown>;
      error?: string;
    }>[];
  }> {
    if (this._destroyed || this._deviceLost || !this.device) {
      throw new Error("Renderer is not active for hot-swap");
    }

    const viewStates = [...new Set([this._defaultViewState, ...this.viewStates.values()])].filter(
      (state): state is ViewRenderState => Boolean(state && !state.stopped)
    );
    const results: Array<{
      id: string;
      ok: boolean;
      rolledBack: boolean;
      durationMs: number;
      details?: Record<string, unknown>;
      error?: string;
    }> = [];

    const runValidated = async (fn: () => Promise<void>): Promise<void> => {
      this.device.pushErrorScope("validation");
      let thrown: unknown = null;
      try {
        await fn();
      } catch (error) {
        thrown = error;
      }
      const gpuErr = await this.device.popErrorScope();
      if (thrown !== null) {
        throw thrown;
      }
      if (gpuErr !== null) {
        throw new Error(gpuErr.message);
      }
    };

    const clearPipelineReadiness = (): void => {
      for (const state of viewStates) {
        this.scenePipelineReadiness.get(state)?.clear();
      }
    };

    const retireLater = (destroyables: readonly { destroy?: () => void }[]): void => {
      this._hotSwapEpoch++;
      clearPipelineReadiness();
      const release = () => {
        for (const item of destroyables) {
          try {
            item.destroy?.();
          } catch {
            // Best-effort cleanup after GPU fence.
          }
        }
      };
      void this.device.queue.onSubmittedWorkDone().then(release, release);
    };

    const resolveExport = <T>(
      req: Readonly<{ id: string; module: Readonly<Record<string, unknown>>; exportName?: string }>,
      defaultName: string
    ): T => {
      const name = req.exportName ?? defaultName;
      const value = req.module[name];
      if (value === undefined) {
        throw new Error(`Hot-swap target '${req.id}' missing export '${name}'`);
      }
      return value as T;
    };

    // Group native material shader builder updates into one transactional rebuild.
    let surfaceDescriptorsOverride:
      | typeof import("../../shaders/native/native_surface.js").nativeSurfacePublicationDescriptors
      | undefined;
    let transparencyDescriptorOverride:
      | typeof import("../../shaders/native/native_transparency.js").nativeTransparencyDescriptor
      | undefined;
    const nativeShaderIds: string[] = [];

    // NativeSurface deferred lighting pass replacement.
    let deferredCtor:
      | typeof import("../lighting/OpaqueDeferredLightingPass.js").OpaqueDeferredLightingPass
      | undefined;
    const lightingPassIds: string[] = [];

    for (const req of requests) {
      if (req.id === "native-surface-shaders") {
        surfaceDescriptorsOverride = resolveExport(req, "nativeSurfacePublicationDescriptors");
        nativeShaderIds.push(req.id);
        continue;
      }
      if (req.id === "native-transparency-shaders") {
        transparencyDescriptorOverride = resolveExport(req, "nativeTransparencyDescriptor");
        nativeShaderIds.push(req.id);
        continue;
      }
      if (req.id === "opaque-deferred") {
        deferredCtor = resolveExport(req, "OpaqueDeferredLightingPass");
        lightingPassIds.push(req.id);
        continue;
      }

      const t0 = performance.now();
      try {
        switch (req.id) {
          case "surface-present": {
            const Ctor = resolveExport<typeof SurfacePresentPass>(req, "SurfacePresentPass");
            const formats = [...this.presents.keys()];
            if (formats.length === 0) {
              formats.push(this._format);
            }
            const debug =
              this._render_debug_view !== RenderDebugViewValue.None &&
              !isNativeSurfaceOverlay(this._render_debug_view);
            const overlay = isNativeSurfaceOverlay(this._render_debug_view);
            const candidates = new Map<GPUTextureFormat, SurfacePresentPass>();
            try {
              await runValidated(async () => {
                const jobs: Promise<void>[] = [];
                for (const fmt of formats) {
                  const profile = fmt === "rgba16float" ? this._displayProfile : "sdr";
                  const next = new Ctor(this.device, fmt, profile);
                  next.setToneMapping(this._displayToneMapping);
                  next.setExposure(this.presentationExposure);
                  candidates.set(fmt, next);
                  jobs.push(next.preparePipelines(debug, overlay));
                }
                await Promise.all(jobs);
              });
            } catch (error) {
              for (const candidate of candidates.values()) {
                candidate.destroy();
              }
              throw error;
            }
            const oldPresents = [...this.presents.values()];
            this.presents.clear();
            for (const [fmt, next] of candidates) {
              this.presents.set(fmt, next);
            }
            this._present = candidates.get(this._format) ?? [...candidates.values()][0]!;
            retireLater(oldPresents);
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100,
              details: { formats }
            });
            break;
          }
          case "bloom": {
            const Ctor = resolveExport<typeof BloomPass>(req, "BloomPass");
            const next = new Ctor(this.device);
            next.setLensFlare(this._lensFlareSettings);
            try {
              await runValidated(() => next.preparePipelines());
            } catch (error) {
              next.destroy();
              throw error;
            }
            const old = this._bloom;
            this._bloom = next;
            retireLater([old]);
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100
            });
            break;
          }
          case "local-exposure": {
            const Ctor = resolveExport<typeof LocalExposurePass>(req, "LocalExposurePass");
            const next = new Ctor(this.device);
            try {
              await runValidated(() => next.preparePipelines());
            } catch (error) {
              next.destroy();
              throw error;
            }
            const old = this._localExposure;
            this._localExposure = next;
            retireLater([old]);
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100
            });
            break;
          }
          case "dof": {
            const Ctor = resolveExport<typeof DiaphragmDofPass>(req, "DiaphragmDofPass");
            const next = new Ctor(this.device);
            try {
              await runValidated(() => next.preparePipelines());
            } catch (error) {
              next.destroy();
              throw error;
            }
            const old = this._depthOfField;
            this._depthOfField = next;
            retireLater([old]);
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100
            });
            break;
          }
          case "motion-blur": {
            const Ctor = resolveExport<typeof MotionBlurPass>(req, "MotionBlurPass");
            const next = new Ctor(this.device);
            try {
              await runValidated(() => next.preparePipelines());
            } catch (error) {
              next.destroy();
              throw error;
            }
            const old = this._motionBlur;
            this._motionBlur = next;
            retireLater([old]);
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100
            });
            break;
          }
          case "environment-resolve": {
            const Ctor = resolveExport<typeof EnvironmentResolvePass>(req, "EnvironmentResolvePass");
            const next = new Ctor(this.device);
            try {
              await runValidated(() => next.preparePipelines());
            } catch (error) {
              next.destroy();
              throw error;
            }
            const old = this._environmentResolve;
            this._environmentResolve = next;
            retireLater([old]);
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100
            });
            break;
          }
          case "render-debug-view": {
            const Ctor = resolveExport<typeof RenderDebugViewPass>(req, "RenderDebugViewPass");
            const next = new Ctor(this._graphics);
            const testView =
              this._render_debug_view !== RenderDebugViewValue.None
                ? this._render_debug_view
                : RenderDebugViewValue.BaseColor;
            try {
              await runValidated(() =>
                next.preparePipelines(
                  testView,
                  this._ambientOcclusionSettings.enabled,
                  ambientOcclusionConsumer(this._ambientOcclusionSettings)
                )
              );
            } catch (error) {
              next.destroy();
              throw error;
            }
            const old = this._renderDebugViewPass;
            this._renderDebugViewPass = next;
            retireLater([old]);
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100
            });
            break;
          }
          case "sun-shadow": {
            const Ctor = resolveExport<typeof SunShadowPass>(req, "SunShadowPass");
            const next = new Ctor(this.device, this._graphics.resource_accounting);
            try {
              await runValidated(() => next.preparePipelines(this._vsmSettings.filterMode, true));
            } catch (error) {
              next.destroy();
              throw error;
            }
            const old = this._sunShadowPass;
            this._sunShadowPass = next;
            retireLater([old]);
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100
            });
            break;
          }
          case "fog": {
            const Ctor = resolveExport<typeof FogView>(req, "FogView");
            const replacements: Array<{ state: ViewRenderState; next: FogView; old: FogView }> = [];
            try {
              await runValidated(async () => {
                for (const state of viewStates) {
                  const next = new Ctor(this.device, this._graphics.resource_accounting);
                  await next.prepare();
                  replacements.push({ state, next, old: state.fog });
                }
              });
            } catch (error) {
              for (const item of replacements) {
                item.next.destroy();
              }
              throw error;
            }
            for (const item of replacements) {
              item.state.fog = item.next;
            }
            retireLater(replacements.map((item) => item.old));
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100,
              details: { views: replacements.length }
            });
            break;
          }
          case "clouds": {
            const Ctor = resolveExport<typeof CloudView>(req, "CloudView");
            const replacements: Array<{ state: ViewRenderState; next: CloudView; old: CloudView }> = [];
            try {
              await runValidated(async () => {
                for (const state of viewStates) {
                  const next = new Ctor(this.device);
                  await next.prepare(this.weatherDiagnosticsEnabled());
                  replacements.push({ state, next, old: state.clouds });
                }
              });
            } catch (error) {
              for (const item of replacements) {
                item.next.destroy();
              }
              throw error;
            }
            for (const item of replacements) {
              item.state.clouds = item.next;
            }
            retireLater(replacements.map((item) => item.old));
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100,
              details: { views: replacements.length }
            });
            break;
          }
          case "atmosphere-view": {
            const Ctor = resolveExport<typeof AtmosphereView>(req, "AtmosphereView");
            const replacements: Array<{ state: ViewRenderState; next: AtmosphereView; old: AtmosphereView }> = [];
            try {
              await runValidated(async () => {
                for (const state of viewStates) {
                  const next = new Ctor(this.device);
                  await next.preparePipelines();
                  replacements.push({ state, next, old: state.atmosphereView });
                }
              });
            } catch (error) {
              for (const item of replacements) {
                item.next.destroy();
              }
              throw error;
            }
            for (const item of replacements) {
              item.state.atmosphereView = item.next;
            }
            retireLater(replacements.map((item) => item.old));
            results.push({
              id: req.id,
              ok: true,
              rolledBack: false,
              durationMs: Math.round((performance.now() - t0) * 100) / 100,
              details: { views: replacements.length }
            });
            break;
          }
          default:
            throw new Error(`Unknown renderer hot-swap target '${req.id}'`);
        }
      } catch (error) {
        results.push({
          id: req.id,
          ok: false,
          rolledBack: true,
          durationMs: Math.round((performance.now() - t0) * 100) / 100,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    if (lightingPassIds.length > 0) {
      const t0 = performance.now();
      try {
        let swappedViews = 0;
        for (const state of viewStates) {
          await state.surface.hotSwapLightingPasses({
            DeferredCtor: deferredCtor
          });
          swappedViews++;
        }
        const elapsed = Math.round((performance.now() - t0) * 100) / 100;
        for (const id of lightingPassIds) {
          results.push({
            id,
            ok: true,
            rolledBack: false,
            durationMs: elapsed,
            details: { views: swappedViews }
          });
        }
      } catch (error) {
        const elapsed = Math.round((performance.now() - t0) * 100) / 100;
        const message = error instanceof Error ? error.message : String(error);
        for (const id of lightingPassIds) {
          results.push({
            id,
            ok: false,
            rolledBack: true,
            durationMs: elapsed,
            error: message
          });
        }
      }
    }

    if (nativeShaderIds.length > 0) {
      const t0 = performance.now();
      const nativeScenes = this._graphics.render_world_if_created?.activeNativeMaterialScenes() ?? [];
      try {
        const sceneStats: Array<{ recompiledBins: number; revision: number; bootstrap: boolean }> = [];
        for (const nativeScene of nativeScenes) {
          sceneStats.push(
            await nativeScene.hotSwapShaderBuilders({
              surfaceDescriptors: surfaceDescriptorsOverride,
              transparencyDescriptor: transparencyDescriptorOverride
            })
          );
        }
        const elapsed = Math.round((performance.now() - t0) * 100) / 100;
        for (const id of nativeShaderIds) {
          results.push({
            id,
            ok: true,
            rolledBack: false,
            durationMs: elapsed,
            details: { scenes: sceneStats.length, sceneStats }
          });
        }
      } catch (error) {
        const elapsed = Math.round((performance.now() - t0) * 100) / 100;
        const message = error instanceof Error ? error.message : String(error);
        for (const id of nativeShaderIds) {
          results.push({
            id,
            ok: false,
            rolledBack: true,
            durationMs: elapsed,
            error: message
          });
        }
      }
    }

    const ok = results.every((r) => r.ok);
    const rolledBack = results.some((r) => r.rolledBack);
    if (results.some((r) => r.ok)) {
      this._hotSwapEpoch++;
      clearPipelineReadiness();
      this._frameCoordinator.onFrameAvailable.send0();
    }
    return { ok, rolledBack, results };
  }
  setPresentationExposure(value: number): void {
    if (!Number.isFinite(value) || value < 0 || value > 16) {
      throw new RangeError("Presentation exposure must be in [0, 16]");
    }
    this.presentationExposure = value;
    for (const present of this.presents.values()) {
      present.setExposure(value);
    }
  }
  /** GPU exposure diagnostics; default one-shot classified debug readback, or
   * `{ mode: "next-frame" }` to attach a zero-extra-submit copy at the next visible frame tail. */
  readExposureDiagnostics(view?: View, options?: { readonly mode?: "one-shot" | "next-frame" }) {
    const state = view ? this.viewStates.get(view) : this._defaultViewState;
    if (!state) {
      throw new Error("View has not been rendered");
    }
    return options?.mode === "next-frame"
      ? state.exposure.requestFrameDiagnostics()
      : state.exposure.readDiagnostics();
  }
  /** Enables or disables the frame-tail async exposure diagnostic ring (default false: 0 copy/map). */
  setExposureDiagnosticsRingEnabled(enabled: boolean, view?: View): void {
    const state = view ? this.viewStates.get(view) : this._defaultViewState;
    if (!state) {
      throw new Error("View has not been rendered");
    }
    state.exposure.setDiagnosticsRingEnabled(enabled);
  }
  /** Latest async frame-tail exposure diagnostic snapshot, or null when not enabled/sampled. */
  latestExposureDiagnostics(view?: View) {
    const state = view ? this.viewStates.get(view) : this._defaultViewState;
    return state?.exposure.latestDiagnostics ?? null;
  }
  /** Read-only history lifecycle evidence; no GPU readback or rendering changes. */
  temporalHistoryEvidence(view?: View) {
    const state = view ? this.viewStates.get(view) : this._defaultViewState;
    if (!state) {
      throw new Error("View has not been rendered");
    }
    return Object.freeze({
      submittedSamples: state.frameCount,
      inputHistoryValid: state.seed.inputHistoryValid,
      color: state.temporal.histories.state("color"),
      identity: state.temporal.histories.state("identity"),
      nativeTaaGeneration: state.nativeTaa?.generation ?? 0,
      fsr3Generation: state.nativeTaa?.generation ?? 0,
      ao: Object.freeze({ valid: false, allocatedBytes: 0, generation: 0 }),
      seedAllocatedBytes: state.seed?.allocatedBytes ?? 0,
      nativeTaaAllocatedBytes: state.nativeTaa?.allocatedBytes ?? 0,
      fsr3AllocatedBytes: 0,
      reconstruction: !this.fsr3_enabled
        ? "off"
        : state.temporalPolicy === "upscale"
          ? "native-tsr"
          : "native-taa",
      temporalPolicy: state.temporalPolicy,
      jitter: state.nativeTaa?.jitterEvidence() ?? null,
      phaseIndex: Math.max(0, state.frameCount - 1) % state.temporal.jitter.jitter_sequence_size
    });
  }

  /** Cold diagnostic audit of every registered TemporalHistoryRegistry slot. */
  temporalHistoryAudit(view?: View) {
    const state = view ? this.viewStates.get(view) : this._defaultViewState;
    if (!state) {
      return null;
    }
    const entries = state.temporal.histories.descriptors().map((desc) => {
      const slot = state.temporal.histories.state(desc.name);
      return {
        name: slot.name,
        semantic: desc.semantic,
        resolutionDomain: desc.resolutionDomain,
        format: desc.format,
        active: slot.active,
        valid: slot.valid,
        readValid: slot.readValid,
        revision: slot.revision,
        invalidationCount: slot.invalidationCount,
        lastInvalidationReason: slot.lastInvalidationReason,
        preExposureScale: slot.preExposureScale
      };
    });
    return Object.freeze({
      submittedSamples: state.frameCount,
      inputHistoryValid: state.seed.inputHistoryValid,
      temporalPolicy: state.temporalPolicy,
      histories: entries
    });
  }
  /** CPU-observed submission/completion evidence, available after initialization.
   * Completion latency includes browser scheduling; it is not GPU frame time. */
  frameSubmissionEvidence() {
    if (!this._frameCoordinator) return null;
    return Object.freeze({
      ...this._frameCoordinator.evidence(),
      /** Real View render submissions, excluding publication/preparation frames. */
      renderedFrameCount: this._defaultViewState?.frameCount ?? 0,
      lastDeferral: this._lastFrameDeferral,
      completionDeferredTicks: this._completionDeferredTicks,
      publicationDeferredTicks: this._publicationDeferredTicks,
      // Submitted temporal history is ordered on the same queue, not gated
      // by host completion. The readiness gate below waits for publications.
      historyDeferredTicks: 0
    });
  }
  /** Wake a host that missed an admission tick, without changing resource fences. */
  get onFrameAvailable(): ChangeSignal {
    return this.frameAvailable;
  }
  get maxFramesInFlight(): number {
    return this._frameCoordinator.maxFramesInFlight;
  }
  set maxFramesInFlight(value: number) {
    this._frameCoordinator.maxFramesInFlight = value;
  }

  get frameAdmissionProfile(): FrameAdmissionProfile {
    return this._frameCoordinator.admissionProfile;
  }
  set frameAdmissionProfile(profile: FrameAdmissionProfile) {
    this._frameCoordinator.admissionProfile = profile;
  }
  get shadowVisibilityEnabled(): boolean {
    return this._shadowVisibilityEnabled;
  }
  set shadowVisibilityEnabled(enabled: boolean) {
    if (this._shadowVisibilityEnabled === enabled) return;
    this._shadowVisibilityEnabled = enabled;
    if (enabled) {
      for (const world of this.worldStates.values()) {
        if (
          world.vsm === null &&
          this._vsmCapabilities !== null &&
          this._vsmCapabilities.profile !== "shadow-disabled"
        ) {
          world.vsm = VsmResources.create(
            this.device,
            this._vsmCapabilities,
            this._graphics.resource_accounting
          );
          if (this._vsm === null) {
            this._vsm = world.vsm;
          }
        }
        world.generation.invalidate();
        world.vsmInitialConverged = false;
      }
    } else {
      this._sunShadowPass?.releaseResources();
      for (const world of this.worldStates.values()) {
        if (world.vsm !== null) {
          const oldVsm = world.vsm;
          world.vsm = null;
          if (this._vsm === oldVsm) {
            this._vsm = null;
          }
          void world.lastFence.catch(() => undefined).then(() => oldVsm.destroy());
        }
      }
      if (this._vsm !== null) {
        const oldTemplate = this._vsm;
        this._vsm = null;
        void this._defaultViewState?.lastFence.catch(() => undefined).then(() => oldTemplate.destroy());
      }
    }
  }
  get render_debug_view(): RenderDebugView {
    return this._render_debug_view;
  }
  set render_debug_view(view: RenderDebugView) {
    if (this._render_debug_view === view) return;
    this._render_debug_view = view;
    this._programCache.clear();
    for (const state of new Set([this._defaultViewState, ...this.viewStates.values()])) {
      state?.invalidate();
    }
  }
  get views(): ViewManager {
    return this._views;
  }
  get output_resolution(): Vec2 {
    return this._output_resolution.clone();
  }
  get texture_depth_current() {
    return this._defaultViewState.targets.depthCurrent;
  }
  get texture_depth_previous() {
    return this._defaultViewState.targets.depthPrevious;
  }
  get internal_resolution_scale(): number {
    return this._render_resolution.x / this._output_resolution.x;
  }
  set internal_resolution_scale(scale: number) {
    this.setResolutionScale(scale);
  }
  get aspect_ratio(): number {
    return this._render_resolution.x / this._render_resolution.y;
  }
  get pixel_ratio(): number {
    const canvas = this.context?.canvas as HTMLCanvasElement | undefined;
    return (
      this.pixelRatioOverride ??
      (canvas?.style && typeof window !== "undefined" ? window.devicePixelRatio : 1)
    );
  }
  /** Resize uses CSS pixels; null restores the display's current DPR. */
  set pixel_ratio(value: number | null) {
    if (value !== null && (!Number.isFinite(value) || value <= 0)) {
      throw new RangeError("pixel ratio must be finite and positive");
    }
    this.pixelRatioOverride = value;
    if (this.device) {
      this.resize(this._width, this._height, true);
    }
  }
  resolutionEvidence() {
    return {
      css: [this._width, this._height] as const,
      output: [this._output_resolution.x, this._output_resolution.y] as const,
      internal: [this._render_resolution.x, this._render_resolution.y] as const,
      pixelRatio: this.appliedPixelRatio,
      renderScale: this.resolutionScale
    };
  }
  private pixelRatioOverride: number | null = null;
  private appliedPixelRatio = 1;
  private resolutionScale = 1;
  private alignScaledDimension(outputDim: number, scale: number): number {
    if (scale >= 1) {
      return Math.max(1, Math.floor(outputDim * scale));
    }
    const raw = Math.max(1, Math.floor(outputDim * scale));
    if (outputDim < 16) {
      return raw;
    }
    const aligned = Math.max(16, Math.round((outputDim * scale) / 16) * 16);
    return Math.min(outputDim, aligned);
  }

  setResolutionScale(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0 || scale > 1)
      throw new RangeError("internal scale must be in (0, 1]");
    if (scale === this.resolutionScale) return;
    this.resolutionScale = scale;
    if (this.device) this.resize(this._width, this._height, true);
  }

  private applyQualityPresetValues(quality: RenderQuality, explicitRenderScale?: number): RenderQualityPreset {
    const preset = resolveRenderQualityPreset(quality);
    this._qualityPreset = preset.quality;
    this.packed_visibility_sse_threshold = preset.sseThreshold;
    this.packed_visibility_motion_sse_scale = preset.motionSseScale;
    this.packed_visibility_periphery_sse_boost = preset.peripherySseBoost;
    this.fsr3_enabled = preset.enableTsr;
    this._temporalJitterEnabled = preset.enableTsr;
    const targetScale = explicitRenderScale ?? preset.renderScale;
    this.resolutionScale = targetScale;
    return preset;
  }

  /** Apply a named V2-W4A quality preset (`"quality" | "balanced" | "performance"`), updating renderScale, SSE & TSR. */
  setQualityPreset(
    quality: RenderQuality,
    options?: Readonly<{ preserveRenderScale?: boolean }>
  ): RenderQualityPreset {
    const prevScale = this.resolutionScale;
    const preset = this.applyQualityPresetValues(
      quality,
      options?.preserveRenderScale ? this.resolutionScale : undefined
    );
    if (this.device) {
      if (this.resolutionScale !== prevScale) {
        this.resize(this._width, this._height, true);
      } else {
        this.invalidateTemporalHistory();
      }
    }
    return preset;
  }
  private resolveReflectionResolutionForState(
    state: ViewRenderState
  ): ScreenSpaceReflectionResolution {
    const requested = this._screenSpaceReflectionsSettings.reflectionResolution;
    const overrideRevision = captureOverrideRevision();
    let admission = state.reflectionAdmission;
    if (!admission || admission.width !== state.width || admission.height !== state.height ||
        admission.requested !== requested || admission.overrideRevision !== overrideRevision) {
      const capacity = resolveReflectionCapacity(state.width, state.height, this.device.limits,
        this._reflectionMemory, requested, captureAmortizationOff("revert.m4-full-rate-res"));
      admission = { width: state.width, height: state.height, requested, overrideRevision, rate: capacity.rate };
      state.reflectionAdmission = admission;
    }
    return admission.rate === 1 ? "full-rate" : admission.rate === 2 ? "low-rate" : "quarter-rate";
  }

  private initialReflectionProfile(materials: readonly StandardMaterial[]): SssrProfile {
    const settings = this._screenSpaceReflectionsSettings;
    return settings.enabled &&
      settings.strength > 0 &&
      materials.some((material) => !material.is_unlit && materialCoverageMode(material) !== "transparent")
      ? "base-coat"
      : "off";
  }

  /** Compile geometry/effect programs from admitted Product metadata while
   * material programs and image pixels prepare. Does not publish or submit. */
  async prepareVirtualGeometryPipelines(
    geometry: Readonly<{ product: boolean; hierarchyMaxDepth: number }>,
    vsmPreparation: Readonly<{ transparent?: boolean; media?: boolean }> = {},
    bootstrap = false
  ): Promise<void> {
    const shadow =
      !bootstrap && this._environmentRuntime !== null &&
      this._shadowVisibilityEnabled &&
      this._vsm !== null &&
      this._vsm.profile !== "shadow-disabled";
    await PipelineCompilationQueue.forDevice(this.device).withScope(
      {
        caller: "RendererCore.prepareVirtualGeometryPipelines",
        phase: bootstrap ? "scene-prepare" : "material-upgrade",
        dependencies: this.initialPreparationJobIds
      },
      () =>
        Promise.all([
          this._visibilityFeature.preparePipelines(
            geometry,
            this.packed_visibility_hzb_enabled,
            this.packed_visibility_current_hzb_late_recheck_enabled,
            shadow
          ),
          ...(this.packed_visibility_hzb_enabled ||
          (geometry.product && this.packed_visibility_current_hzb_late_recheck_enabled)
            ? [HierarchicalZBuffer.preparePipelines(this._graphics)]
            : []),
          ...(shadow
            ? [
                this._vsmDepthBounds.preparePipelines(),
                this._vsmReceiverDemand.preparePipelines(vsmPreparation),
                this._vsmAllocatePages.preparePipelines(),
                this._vsmAtlasRaster.preparePipelines(),
                this._vsmInvalidation.preparePipelines(),
                this._localVsmPass.preparePipelines(geometry)
              ]
            : [])
        ])
    );
  }

  /** Real SSSR owner creation stays behind scene demand and retirement.
   * Native material output preparation does not own this effect's lifetime. */
  private startReflectionPreparation(state = this._defaultViewState, scene?: Scene): void {
    if (state.reflection !== null || state.reflectionReady !== null || state.reflectionError !== undefined) {
      return;
    }
    const initialization = ++state.reflectionInitialization;
    const device = this.device;
    const physical = this._initializationConfig?.enablePhysicalEnvironment !== false;
    const compileQueue = PipelineCompilationQueue.forDevice(device);
    compileQueue.armFirstUseObservation();
    state.reflectionReady = compileQueue.withScope(
      {
        caller: "RendererCore.startReflectionPreparation",
        phase: "reflections",
        dependencies:
          this.scenePreparationJobIds.length > 0
            ? this.scenePreparationJobIds
            : this.initialPreparationJobIds
      },
      () =>
        HybridReflectionsRuntime.create(
          device,
          this._reflectionMemory,
          this._graphics.resource_accounting,
          physical &&
            scene &&
            scene.volumetrics.enabled
            ? "cloud"
            : physical && scene && scene.physical_environment.source === "physical"
              ? "air"
              : "none",true
        )
    ).then(
      (owner) => {
        if (
          this._destroyed ||
          this._deviceLost ||
          this.device !== device ||
          state.stopped ||
          initialization !== state.reflectionInitialization
        ) {
          owner.destroy();
        } else {
          state.reflection = owner;
          this._frameCoordinator.onFrameAvailable.send0();
        }
      },
      (error: unknown) => {
        if (initialization === state.reflectionInitialization) {
          state.reflectionError = error;
        }
      }
    );
  }

  private async prepareNativeScenePipelines(
    handle: GpuRenderWorldHandle,
    command: GPUCommandContext,
    clouds: boolean,
    localLights: boolean,
    bootstrapFirstFrame: boolean,
    fog = false
  ): Promise<void> {
    const world = this._graphics.render_world;
    const runtime = world.previewStagedRuntime(handle);
    const reflectionProfile = this.initialReflectionProfile(runtime.materials);
    const epoch = this.deviceEpoch;
    try {
      await PipelineCompilationQueue.forDevice(this.device).withScope(
        {
          caller: "RendererCore.prepareNativeScenePipelines",
          phase: bootstrapFirstFrame ? "scene-prepare" : "material-upgrade",
          dependencies: this.initialPreparationJobIds
        },
        () =>
          world.prepareNativeMaterials(
            handle,
            command,
            this._environmentRuntime !== null,
            reflectionProfile,
            this.recordImageBatch,
            this._globalIlluminationSettings.enabled,
            localLights,
            this._vsmSettings.filterMode,
            ambientOcclusionConsumer(this._ambientOcclusionSettings),
            clouds,
            bootstrapFirstFrame,
            fog
          )
      );
      await this.imagePreparationTail;
      await this.drainImagePreparation();
    } catch (error) {
      await this.imagePreparationTail;
      if (this.deviceEpoch === epoch) {
        this.imagePreparationCommand?.abort(error);
        this.imagePreparationCommand = undefined;
        this.imagePreparationCount = 0;
      }
      throw error;
    }
  }

  gpuRenderWorldEvidence(): GpuRenderWorldEvidence {
    return this._graphics.render_world.evidence();
  }

  packedTransparentInstanceCount(scene: Scene): number {
    return this._graphics.render_world.transparentInstanceCount(scene);
  }

  /** Withdraw membership before releasing the last content lease. Query and
   * raster readers are included in the same successful retirement boundary. */
  releaseScene(scene: Scene): Promise<void> {
    const previous = this.sceneRetirements.get(scene);
    if (previous && !this._publications.has(scene)) {
      return previous;
    }
    const retirement = this.releasePublication(scene);
    this.sceneRetirements.set(scene, retirement);
    const forget = () => {
      if (this.sceneRetirements.get(scene) === retirement) {
        this.sceneRetirements.delete(scene);
      }
    };
    void retirement.then(forget, forget);
    return retirement;
  }
  private async releasePublication(scene: Scene): Promise<void> {
    const publication = this._publications.get(scene);
    const epoch = this.deviceEpoch;
    this._publications.delete(scene);
    this._budgetedStartupScenes.delete(scene);
    const source = this.releaseAttachments.get(scene);
    this.releaseAttachments.delete(scene);
    source?.lifetime.abort(new Error("Scene release attachment withdrawn"));
    // A queued publication/capacity receipt may require another successful RAF.
    // Cancel it now, before joining the serialized tail that waits on it.
    publication?.cancelPreparation(new Error("Scene publication was withdrawn"));
    if (publication) this.retiringPublications.add(publication);
    const withdrawal = this._publicationTail.then(() => {
      if (this.deviceEpoch === epoch && !this._destroyed) return this.withdrawScene(scene);
    });
    this._publicationTail = withdrawal.catch(() => undefined);
    try {
      await withdrawal;
      await source?.pending?.catch(() => undefined);
      source?.attachment?.detach();
      await publication?.dispose(Promise.resolve());
      if (publication) this.retiringPublications.delete(publication);
    } catch (error) {
      if (this.deviceEpoch === epoch) this._deviceLost = true;
      throw error;
    }
  }

  private async withdrawScene(
    scene: Scene,
    frameOwned = false,
    current: () => boolean = () => true
  ): Promise<void> {
    this._sceneRefinement.get(scene)?.cancel();
    this._sceneRefinement.delete(scene);
    if (this._destroyed) return;
    const runtime = this._graphics.render_world_if_created?.runtime(scene);
    const effects = this.worldStates.get(scene);
    let fence: Promise<void>;
    if (runtime) {
      let command: GPUCommandContext | undefined;
      const encode = () => {
        command = GPUCommandContext.create(this._graphics, "Renderer/GpuRenderWorld/release-transaction");
        try {
          this._visibilityFeature.release(runtime, command);
          this._vsmAtlasRaster?.release(runtime, command);
          this._localVsmPass?.releaseForRuntime(runtime, command);
          this._graphics.render_world.release(scene, command);
          this._views.releaseScene(scene, command);
          this._environments.release(scene, command);
          return command;
        } catch (error) {
          command.abort(error);
          throw error;
        }
      };
      try {
        if (frameOwned) await this._frameCoordinator.enqueueDeferredTransaction(encode, current, undefined, true);
        else encode().finish();
        fence = Promise.all([
          command!.gpuDone,
          this.releaseWorldGi(scene, command!.gpuDone),
          this.releaseWorldSceneQuery(scene, command!.gpuDone)
        ]).then(() => undefined);
      } catch (error) {
        if (command && !command.closed) command.abort(error);
        throw error;
      }
    } else {
      fence = this.device.queue.onSubmittedWorkDone();
      if (effects?.gi || effects?.worldQuery) {
        fence = Promise.all([
          fence,
          this.releaseWorldGi(scene, fence),
          this.releaseWorldSceneQuery(scene, fence)
        ]).then(() => undefined);
      }
    }
    await fence;
    if (effects && this.worldStates.get(scene) === effects) {
      this.worldStates.delete(scene);
      effects.destroy();
    }
    this._graphics.releaseSceneWind(scene);
    this._modelResidency?.streaming?.releaseWorldDemand(scene);
    for (const view of this._streamingCameraMatrices.keys()) {
      if (view.scene === scene) this._streamingCameraMatrices.delete(view);
    }
    if (!this._publications.has(scene) && ![...this.ownedViews].some((view) => view.scene === scene)) {
      scene.onDisposed.remove(this.onSceneDisposed, this);
      this.observedScenes.delete(scene);
    }
  }

  gpuOwnerCreationEvidence(): GraphicsOwnerCreationEvidence {
    return this._graphics.ownerCreationEvidence();
  }
  geometryStreamingError(): string | null {
    return this._geometryStreamingError;
  }
  memoryEvidence(): GraphicsMemoryEvidence {
    return this._graphics.memoryEvidence();
  }
  mainFrameGraphEvidence() {
    const last = this._lastFrameGraph;
    if (!last) return null;
    return Object.freeze({
      cacheKey: last.cacheKey,
      program: last.program,
      dump: last.compiled.dump(),
      resources: summarizeFrameGraphResources(last.compiled)
    });
  }

  async initialize(options: RendererInitializeOptions = {}): Promise<void> {
    this.startup.initializeStartedAtMs ??= performance.now();
    if (this._destroyed) throw new Error("Destroyed Renderer cannot initialize");
    const gpu = navigator.gpu;
    if (!gpu) throw new Error("WebGPU is unavailable");
    const config = mergeRendererConfig(this._rendererConfig, options.config);
    validateRendererConfig(config);
    this.setAmbientOcclusionSettings(options.config?.ambientOcclusion ?? {});
    this.setScreenSpaceReflectionsSettings(options.config?.screenSpaceReflections ?? {});
    this.setGlobalIlluminationSettings(options.config?.globalIllumination ?? {});
    if (options.config?.vsm !== undefined) {
      this.setVsmSettings(options.config.vsm);
    }
    if (options.config?.bloom !== undefined) {
      this.bloom_enabled = options.config.bloom;
    }
    if (options.config?.toneMapping !== undefined) {
      this.setToneMapping(options.config.toneMapping);
    }
    if (config.postProcess !== undefined) {
      this._postProcessDefaults =
        config.toneMapping !== undefined && config.postProcess.colorGrading?.toneMapping === undefined
          ? Object.freeze({
              ...config.postProcess,
              colorGrading: Object.freeze({
                ...config.postProcess.colorGrading,
                toneMapping: config.toneMapping
              })
            })
          : config.postProcess;
    }
    this._initializationConfig = config;
    if (config.quality !== undefined) {
      this.applyQualityPresetValues(config.quality, config.renderScale);
    } else {
      this.resolutionScale = config.renderScale ?? 1;
    }
    let context = options.context;
    if (!context) {
      const canvas = document.createElement("canvas");
      canvas.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;display:block";
      context = canvas.getContext("webgpu") ?? undefined;
      if (!context) throw new Error("Cannot obtain a WebGPU canvas context");
    }
    if (options.device && !options.adapter) {
      throw new Error("A caller-owned GPUDevice requires its originating GPUAdapter");
    }
    const adapter =
      options.adapter ??
      (await gpu.requestAdapter({
        powerPreference: "high-performance",
        featureLevel: "core"
      }));
    if (!adapter) throw new Error("No WebGPU adapter");
    const devicePlan = planWebGpuDevice(gpu, adapter, config, options.device);
    const envelope = resolveVramGovernorOptions(config.vramGovernor);
    const vt = virtualTextureSettings(config.virtualTextures);
    const reflectionMemory = resolveSssrMemorySettings(config.screenSpaceReflectionsMemory);
    if (envelope.budgetBytes !== null && (config.screenSpaceReflectionsMemory?.ownerMaxBytes ?? 0) > envelope.budgetBytes) {
      throw new RangeError("Reflection owner exceeds the application resource ceiling");
    }
    const reflectionOwnerBytes = Math.min(reflectionMemory.ownerMaxBytes, envelope.budgetBytes ?? Infinity);
    if ((config.screenSpaceReflectionsMemory?.maxBytes ?? 0) > reflectionOwnerBytes) {
      throw new RangeError("Reflection active workset exceeds the admitted owner ceiling");
    }
    this._reflectionMemory = { ownerMaxBytes: reflectionOwnerBytes, maxBytes: Math.min(reflectionMemory.maxBytes, reflectionOwnerBytes) };
    const device = options.device ?? await adapter.requestDevice({
      requiredFeatures: [...devicePlan.features], requiredLimits: devicePlan.limits
    });
    let vsmCapabilities: VsmCapabilities | null = null;
    try {
      devicePlan.verifyDevice(device);
      const canvas = context.canvas as HTMLCanvasElement;
      const dpr = this.pixelRatioOverride ?? (canvas.style && typeof window !== "undefined" ? window.devicePixelRatio : 1);
      planNativeExecutionBins(device.limits, {
        width: Math.max(1, Math.round((canvas.clientWidth || canvas.width) * dpr)),
        height: Math.max(1, Math.round((canvas.clientHeight || canvas.height) * dpr)),
        bins: []
      });
      if (config.enableVsm !== false && config.enablePhysicalEnvironment !== false) {
        const atlasMiB = Math.min(options.vsmResourceBudget?.atlasMiB ?? 64, (envelope.budgetBytes ?? Infinity) / 1024 ** 2);
        vsmCapabilities = negotiateVsmCapabilities(device, { ...options.vsmResourceBudget, atlasMiB });
        if (vsmCapabilities.profile === "shadow-disabled") throw new RangeError(vsmCapabilities.reason);
      }
    } catch (error) {
      if (!options.device) device.destroy();
      throw error;
    }
    this._ownsDevice = options.device === undefined;
    this._vsmRequest = options.vsmResourceBudget === undefined ? undefined : { ...options.vsmResourceBudget };
    this.device = device;
    this.context = context;
    this._adapterInfo = captureGpuAdapterIdentity(adapter.info);
    this._capabilities = Object.freeze({
      features: Object.freeze([...device.features].sort()),
      limits: Object.freeze({
        maxStorageBuffersPerShaderStage: Number(device.limits.maxStorageBuffersPerShaderStage),
        maxColorAttachmentBytesPerSample: Number(device.limits.maxColorAttachmentBytesPerSample),
        maxBufferSize: Number(device.limits.maxBufferSize),
        maxStorageBufferBindingSize: Number(device.limits.maxStorageBufferBindingSize)
      }),
      record: captureWebGpuCapabilityRecord(gpu, device, adapter)
    });
    device.lost.then((info) => {
      if (!this._destroyed && this.device === device) {
        this._deviceLost = true;
        for (const progress of this._sceneRefinement.values()) {
          progress.cancel();
        }
        this.texturePreparationAbort.abort(new Error("Device lost during texture preparation"));
        this._modelResidency?.streaming?.destroy();
        this.devtools.replaceDevice();
        this._instrumentation.retire();
        if (info.reason !== "destroyed") console.error("GPUDevice lost", info);
      }
    });
    const resolvedGeometryProducts = resolveRendererGeometryProductsConfig(device.limits, config);
    const residencyPlan = selectGeometryProductResidencyProfileV1(
      {
        maxBufferSize: Number(device.limits.maxBufferSize),
        maxStorageBufferBindingSize: Number(device.limits.maxStorageBufferBindingSize),
        maxStorageBuffersPerShaderStage: Number(device.limits.maxStorageBuffersPerShaderStage)
      },
      resolvedGeometryProducts?.residency
    );
    if (residencyPlan.enabled) {
      registerGeometryBankCount(device, residencyPlan.bankCount);
    }
    this._graphics = new GraphicsContext(
      device,
      this._instrumentation,
      config.geometryResidency,
      config.frameGeometry?.ownerMaxBytes,
      vt,
      config.imageTextureKernels,
      config.diagnosticExperiment,
      config.foliage,
      config.vramGovernor
    );
    await this._graphics.initialize();
    this.devtools.setCaptureMetadata({
      environment: {
        browser: typeof navigator === "undefined" ? null : navigator.userAgent,
        adapter: captureGpuAdapterIdentity(adapter.info),
        features: [...device.features],
        limits: captureWebGpuLimits(device.limits)
      }
    });
    const canvas = context.canvas as HTMLCanvasElement;
    this._width = Math.max(1, canvas.clientWidth || canvas.width);
    this._height = Math.max(1, canvas.clientHeight || canvas.height);
    // E2 freezes the device-epoch profile and owns persistent resources. E4/E5
    // publish demand and residency work through the same Frame Program submit.
    // The raster pass needs the initialized GraphicsContext; constructing it
    // earlier would dereference an undefined device owner.
    // Directional VSM has one consumer: the Physical Sun in Native Surface.
    if (vsmCapabilities !== null) {
      if (this._destroyed || this._deviceLost || this.device !== device) {
        throw new Error("Renderer initialization ended before VSM setup");
      }
      const accounting = this._graphics.resource_accounting;
      this._vsmCapabilities = vsmCapabilities;
      this._vsm = VsmResources.create(device, vsmCapabilities, accounting);
      this._vsmDepthBounds = new VsmDepthBoundsPass(device, accounting);
      this._vsmReceiverDemand = new VsmReceiverDemandPass(device, config.diagnosticExperiment?.vsmReceiverDemand, accounting);
      this._vsmAllocatePages = new VsmAllocatePagesPass(device, accounting);
      this._vsmAtlasRaster = new VsmAtlasRasterPass(this._graphics);
      this._vsmInvalidation = new VsmInvalidationPass(device, accounting);
      this._localVsmPass = new LocalVsmPass(this._graphics);
    }
    this._frameCoordinator = new FrameCoordinator(this._graphics);
    this._frameCoordinator.setTransientOverlapBudget(envelope.normalTransientOverlapBytes);
    this._frameCoordinator.onFrameAvailable.add(() => this.frameAvailable.send0());
    this._environments = new GPUSceneEnvironmentManager(this._graphics);
    this._views = new ViewManager(this._graphics);
    this._visibilityFeature = new VisibilityFeature(this._graphics);
    this._visibilityCounter = new VisibilityCounterPass();
    this._format = gpu.getPreferredCanvasFormat();
    this._displayProfile = "sdr";
    if (config.displayProfile === "hdr-auto" && globalThis.matchMedia?.("(dynamic-range: high)").matches) {
      try {
        this.context.configure({
          device,
          format: "rgba16float",
          alphaMode: "opaque",
          colorSpace: "display-p3",
          toneMapping: { mode: "extended" }
        });
        const actual = this.context.getConfiguration();
        if (
          actual?.format === "rgba16float" &&
          actual.colorSpace === "display-p3" &&
          actual.toneMapping?.mode === "extended"
        ) {
          this._format = "rgba16float";
          this._displayProfile = "hdr";
        }
      } catch {
        // The SDR configure in resize is the fallback on unsupported devices.
      }
    }
    this._present = new SurfacePresentPass(
      device,
      this._format,
      this._displayProfile,
      this._graphics.resource_accounting
    );
    this.presents.set(this._format, this._present);
    this._environmentResolve = new EnvironmentResolvePass(device, this._graphics.resource_accounting);
    this._impostorPass = new OctahedralImpostorPass(device, this._graphics.resource_accounting);
    this._groundCoverPass = new GroundCoverPass(device, this._graphics.resource_accounting);
    this._sunShadowPass = new SunShadowPass(device, this._graphics.resource_accounting);
    const initCompileQueue = PipelineCompilationQueue.forDevice(device);
    const initStage = initCompileQueue.trackStage(
      { caller: "RendererCore.initialize", phase: "initialize" },
      () => {
        this._defaultViewState = new ViewRenderState(
          this._graphics,
          config,
          undefined,
          undefined,
          this.deviceEpoch
        );
        if (this.exposureSettingsPending) this._defaultViewState.exposure.setSettings(this.exposureSettingsPending);
        if (this.autoExposureOverride !== null) {
          this._defaultViewState.exposure.setAutoExposure(this.autoExposureOverride, this.fixedExposure);
        }
        this.viewOutput = new ViewOutputPass(device, this._graphics.resource_accounting);
        this._sssrDebug = new SssrDebug(device);
        this._bloom = new BloomPass(device, this._graphics.resource_accounting);
        this._bloom.setLensFlare(this._lensFlareSettings);
        this._localExposure = new LocalExposurePass(device, this._graphics.resource_accounting);
        this._depthOfField = new DiaphragmDofPass(device, this._graphics.resource_accounting);
        this._motionBlur = new MotionBlurPass(device, this._graphics.resource_accounting);
        this._renderDebugViewPass = new RenderDebugViewPass(this._graphics);

        // The pinned Takram LUT profile is device-local and recorded into the
        // first frame submission; consumers can bind its immutable views by
        // generation without owning the LUT lifetime.
        if (config.enablePhysicalEnvironment !== false) {
          this._environmentRuntime = new PhysicalEnvironmentRuntime(device, this._graphics.resource_accounting);
          this._environmentRuntime.clearSkyIblUpdatesEnabled =
            this._physicalClearSkyIblUpdatesEnabled;
          this._environmentRuntime.setClearSkyProbeSpacingMeters(
            this._physicalClearSkyProbeHorizontalStepMeters,
            this._physicalClearSkyProbeVerticalStepMeters
          );
        }

        this.resize(this._width, this._height, true);
        // Begin device/profile-only work now so cooked directory/payload IO can
        // overlap it. Scene-dependent AO/material/geometry variants remain at their
        // exact scene gate. Retain rejection for that gate rather than retry silently.
        const initialPolicy = frameTemporalPolicy({
          internalWidth: this._render_resolution.x,
          internalHeight: this._render_resolution.y,
          outputWidth: this._output_resolution.x,
          outputHeight: this._output_resolution.y,
          fsr3Enabled: this.fsr3_enabled
        });
        return Promise.all([
          prepareStartupGeometryQualification(device),
          this._present.preparePipelines(this._render_debug_view !== RenderDebugViewValue.None && !isNativeSurfaceOverlay(this._render_debug_view), isNativeSurfaceOverlay(this._render_debug_view)),
          this._defaultViewState.exposure.preparePipelines(),
          ...(this.bloom_enabled ? [this._bloom.preparePipelines(this._lensFlareSettings.enabled)] : []),
          // Environment Resolve depends on the scene physical/OIT/mask/cloud
          // profile; its exact variant is prepared at the scene gate below.
          ...(this._environmentRuntime
            ? [this._environmentRuntime.preparePipelines(false)]
            : []),
          ...(initialPolicy !== "bypass"
            ? [
                this._defaultViewState.nativeTaa.preparePipelines(initialPolicy === "upscale"),
                this._defaultViewState.seed.preparePipelines()
              ]
            : [])
        ]);
      }
    );
    this.initialPipelinePreparation = initStage.result;
    this.initialPreparationJobIds = initStage.jobIds;
    void this.initialPipelinePreparation.catch(() => undefined);
    this.startup.initializeReadyAtMs = performance.now();
  }

  resize(width: number, height: number, force = false): void {
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      throw new RangeError("CSS viewport dimensions must be finite");
    }
    const ratio = this.pixel_ratio;
    const nextWidth = Math.max(1, Math.floor(width));
    const nextHeight = Math.max(1, Math.floor(height));
    if (
      !force &&
      nextWidth === this._width &&
      nextHeight === this._height &&
      ratio === this.appliedPixelRatio
    ) {
      return;
    }
    const outputWidth = Math.max(1, Math.round(nextWidth * ratio));
    const outputHeight = Math.max(1, Math.round(nextHeight * ratio));
    planNativeExecutionBins(this.device.limits, {
      width: outputWidth,
      height: outputHeight,
      bins: []
    });
    this.appliedPixelRatio = ratio;
    this._width = nextWidth;
    this._height = nextHeight;
    this._output_resolution.set(outputWidth, outputHeight);
    this._render_resolution.set(
      this.alignScaledDimension(outputWidth, this.resolutionScale),
      this.alignScaledDimension(outputHeight, this.resolutionScale)
    );
    this.prepareScratchExtent(
      this._defaultViewState,
      this._render_resolution.x,
      this._render_resolution.y,
      outputWidth,
      outputHeight
    );
    this._defaultViewState.targets.resize(
      this._render_resolution.x,
      this._render_resolution.y,
      this._defaultViewState.lastFence
    );
    const canvas = this.context.canvas as HTMLCanvasElement;
    canvas.width = outputWidth;
    canvas.height = outputHeight;
    if (canvas.style) {
      canvas.style.width = `${this._width}px`;
      canvas.style.height = `${this._height}px`;
    }
    this.context.configure({
      device: this.device,
      format: this._format,
      alphaMode: "opaque",
      ...(this._displayProfile === "hdr"
        ? {
            colorSpace: "display-p3" as const,
            toneMapping: { mode: "extended" as const }
          }
        : {})
    });
  }

  private scenePrecipitationFlags(scene: Scene): {
    readonly precipitationEnabled: boolean;
    readonly occlusionEnabled: boolean;
    readonly lightningBoltPrepare: boolean;
    readonly lightningBoltActive: boolean;
    readonly exposureHold: boolean;
  } {
    const snap = scene.weather.snapshot();
    if (!snap.enabled) {
      return {
        precipitationEnabled: false,
        occlusionEnabled: false,
        lightningBoltPrepare: false,
        lightningBoltActive: false,
        exposureHold: false
      };
    }
    const precipitationEnabled =
      snap.controls.precipitationEnabled &&
      snap.precipitation.type !== "none" &&
      snap.precipitation.intensity > 1e-4;
    const surfaceActive =
      snap.controls.surfaceWeatherEnabled &&
      (snap.surface.wetness > 1e-4 ||
        snap.surface.puddleLevel > 1e-4 ||
        snap.surface.snowAccumulation > 1e-4);
    const lightningBoltActive =
      snap.controls.lightningEnabled &&
      snap.lightning.active &&
      snap.lightning.activeBolt !== null &&
      snap.lightning.envelope > 1e-4;
    const lightningBoltPrepare =
      snap.controls.lightningEnabled &&
      (lightningBoltActive || snap.lightning.activity > 1e-4 || snap.lightning.active);
    const exposureHold =
      snap.controls.lightningEnabled &&
      snap.controls.exposureHoldEnabled &&
      snap.lightning.exposureHold;
    return {
      precipitationEnabled,
      occlusionEnabled: precipitationEnabled || surfaceActive,
      lightningBoltPrepare,
      lightningBoltActive,
      exposureHold
    };
  }

  private weatherDiagnosticsEnabled(): boolean {
    const runtime = this._instrumentation.runtime;
    return (
      runtime.mode !== "off" &&
      runtime.profileId !== null &&
      (runtime.profile(runtime.profileId)?.groups.includes("weather") ?? false)
    );
  }

  private diagnosticLayoutKey(visibilityDiagnostics: boolean): string {
    return (
      (this._rendererConfig.diagnosticExperiment?.vsmReceiverDemand ? "vsm-receiver-workgroups-v1" : "none") +
      `/visibility-${visibilityDiagnostics ? "key-shape-v2" : "off"}`
    );
  }

  private frameProgramOwners(
    visibilityDiagnostics: boolean,
    state = this._defaultViewState,
    world?: WorldRenderState
  ): FrameProgramOwners {
    return {
      diagnosticLayoutKey: this.diagnosticLayoutKey(visibilityDiagnostics),
      visibilityCounter: this._visibilityCounter,
      visibilityDiagnostics,
      visibility: this._visibilityFeature,
      temporalSeed: state.seed,
      surface: state.surface,
      impostors: this._impostorPass,
      groundCover: this._groundCoverPass,
      sunShadow: this._sunShadowPass,
      transparency: state.transparency,
      sssrDebug: this._sssrDebug,
      radiometry: state.exposure,
      depthOfField: this._depthOfField,
      motionBlur: this._motionBlur,
      bloom: this._bloom,
      localExposure: this._localExposure,
      debug: this._renderDebugViewPass,
      present: this.presentFor(state.format),
      environmentResolve: this._environmentResolve,
      localLightWork: state.localLights,
      vsmDepthBounds: world?.depthBounds ?? this._vsmDepthBounds,
      vsmReceiverDemand: this._vsmReceiverDemand,
      vsmAllocatePages: this._vsmAllocatePages,
      vsmAtlasRaster: this._vsmAtlasRaster,
      vsmInvalidation: this._vsmInvalidation
    };
  }

  private readonly readyRequestedHotToggles=new WeakMap<ViewRenderState,ReadyHotToggleSnapshot>();
  private readonly committedReflectionFrameSettings=new WeakMap<ViewRenderState,ScreenSpaceReflectionsSettings>();
  private lastCommittedReflectionFrameSettings:ScreenSpaceReflectionsSettings|null=null;
  private readonly committedAoFrameSettings=new WeakMap<ViewRenderState,AmbientOcclusionSettings>();
  private lastCommittedAoFrameSettings:AmbientOcclusionSettings|null=null;
  private readonly shadingFacts = new WeakMap<
    GpuRenderWorldRuntime,
    {
      summary: GpuRenderWorldRuntime["activeShadingSummary"];
      bindings: GpuRenderWorldRuntime["materialResources"]["bindingSets"];
      activeSets: number[];
      textureBankMask: number;
    }
  >();

  private obtainShadingFacts(runtime: GpuRenderWorldRuntime) {
    const summary = runtime.activeShadingSummary;
    const bindings = runtime.materialResources.bindingSets;
    const previous = this.shadingFacts.get(runtime);
    if (previous?.summary === summary && previous.bindings === bindings) {
      return previous;
    }
    const activeSets: number[] = [];
    let textureBankMask = 0;
    for (let setId = 0; setId < summary.standardSetRefCounts.length; setId++) {
      if (summary.standardSetRefCounts[setId]! + summary.coatedSetRefCounts[setId]! > 0) {
        const set = bindings.find((candidate) => candidate.id === setId);
        if (!set) {
          throw new Error(`Active texture set ${setId} is not resident`);
        }
        activeSets.push(setId);
        textureBankMask |= set.textureBankMask;
      }
    }
    const next = {
      summary,
      bindings,
      activeSets,
      textureBankMask: textureBankMask || 1
    };
    this.shadingFacts.set(runtime, next);
    return next;
  }

  private _globalIlluminationSettings = globalIlluminationSettings({});

  get globalIlluminationSettings(): GlobalIlluminationSettings {
    return this._globalIlluminationSettings;
  }

  /** On-demand CPU bookkeeping snapshot of the GI owner for debug tools. No GPU
   * readback, submission or timing; null before owner creation or after retirement. */
  globalIlluminationEvidence(scene?: Scene) {
    const selected = scene ?? this.defaultView?.scene;
    const world = selected
      ? this.worldStates.get(selected)
      : this.worldStates.size === 1
        ? this.worldStates.values().next().value
        : undefined;
    return world?.gi?.cost ?? null;
  }

  /** Test-only hook (G1 step 5's `gi-sdf-trace` Sponza oracle): see
   * `GiRenderer.oracleWorldState`'s doc comment. No production code path reads this. */
  globalIlluminationOracleWorldState(scene?: Scene) {
    const selected = scene ?? this.defaultView?.scene;
    const world = selected
      ? this.worldStates.get(selected)
      : this.worldStates.size === 1
        ? this.worldStates.values().next().value
        : undefined;
    return world?.gi?.oracleWorldState ?? null;
  }

  /** Test-only oracle hook forwarder for G2 pre-work benchmarks/validation. */
  setGlobalIlluminationOracleHooks(
    scene: Scene | undefined,
    hooks: Parameters<GiRenderer["setOracleHooks"]>[0]
  ): void {
    const selected = scene ?? this.defaultView?.scene;
    const world = selected
      ? this.worldStates.get(selected)
      : this.worldStates.size === 1
        ? this.worldStates.values().next().value
        : undefined;
    world?.gi?.setOracleHooks(hooks);
  }

  /** Atomic desired settings. Disabling retires every GI owner after its last
   * frame fence; a profile change rebuilds the World field at the next frame (the
   * replaced field retires after the next submitted GI frame); contactOcclusion
   * applies at the next frame. No setting recompiles the frame program. */
  setGlobalIlluminationSettings(patch: Partial<GlobalIlluminationSettings>): void {
    const next = globalIlluminationSettings(patch, this._globalIlluminationSettings);
    this._globalIlluminationSettings = next;
    for (const world of this.worldStates.values()) {
      if (!next.enabled) {
        world.gi?.retire(world.lastFence);
        world.gi = null;
      } else {
        world.gi?.applySettings(next);
      }
    }
    if (!next.enabled) {
      for (const state of this.viewStates.values()) {
        state.surface.deferredLighting.releaseHalfGiTargets();
      }
    }
  }

  private releaseWorldGi(scene: Scene, fence: Promise<void>): Promise<void> | undefined {
    const world = this.worldStates.get(scene);
    const gi = world?.gi ?? null;
    if (world === undefined || gi === null) {
      return undefined;
    }
    world.gi = null;
    return gi.releaseWorld(fence);
  }

  private releaseWorldSceneQuery(scene: Scene, fence: Promise<void>): Promise<void> | undefined {
    const world = this.worldStates.get(scene);
    const worldQuery = world?.worldQuery ?? null;
    if (world === undefined || worldQuery === null) {
      return undefined;
    }
    world.worldQuery = null;
    return worldQuery.releaseWorld(fence);
  }

  createView(options: ViewOptions): View {
    if (this._destroyed || !this.device) {
      throw new Error("View creation requires an initialized Renderer");
    }
    const view = new View(options, (changed, reason, next) => {
        if (reason === "cut") {
        return;
      }
      const state = this.viewStates.get(changed);
      if (
        reason === "configure" &&
        next?.scene === changed.scene &&
        (next.fixedExposure === changed.options.fixedExposure ||
          (next.fixedExposure !== undefined && changed.options.fixedExposure !== undefined))
      ) {
        if (state && next.fixedExposure !== changed.options.fixedExposure) {
          state.exposure.setFixedExposure(next.fixedExposure!);
        }
        state?.invalidate();
        return;
      }
      if (state) {
        this.viewStates.delete(changed);
        const context = this._views.peek(changed);
        if (context) {
          this._visibilityFeature.releaseView(context.camera.buffer, state.lastFence);
          this._modelResidency?.streaming?.releaseDemandContext(changed);
          const transparentDemand = peekTransparentDemandContext(changed);
          if (transparentDemand) {
            this._modelResidency?.streaming?.releaseDemandContext(transparentDemand);
          }
          this._streamingCameraMatrices.delete(changed);
          this.worldStates.get(changed.scene)?.gi?.releaseView(context, state.lastFence);
        }
        this._views.remove(changed, state.lastFence);
        if (state === this._defaultViewState && changed === this.defaultView && !this._explicitlyDestroyed) {
          this._defaultViewState = new ViewRenderState(
            this._graphics,
            this._initializationConfig!,
            state,
            undefined,
            this.deviceEpoch
          );
        }
        this.retiredViewStates.add(state);
        void state.lastFence.then(
          () => {
            state.destroy();
            this.retiredViewStates.delete(state);
          },
          () => {}
        );
      }
      if (reason === "dispose") {
        this.ownedViews.delete(changed);
      }
    });
    this.observeScene(options.scene);
    this.ownedViews.add(view);
    return view;
  }

  private obtainWorldState(scene: Scene): WorldRenderState {
    let world = this.worldStates.get(scene);
    if (!world) {
      if (!this.worldTemplateTaken) {
        world = new WorldRenderState(
          this._vsm,
          this._vsm && this._vsm.profile !== "shadow-disabled" ? this._vsmDepthBounds : null,
          this._environmentRuntime
        );
        this.worldTemplateTaken = true;
      } else {
        const physical = this._environmentRuntime
          ? new PhysicalEnvironmentRuntime(this.device, this._graphics.resource_accounting)
          : null;
        if (physical) {
          physical.clearSkyIblUpdatesEnabled = this._physicalClearSkyIblUpdatesEnabled;
          physical.setClearSkyProbeSpacingMeters(
            this._physicalClearSkyProbeHorizontalStepMeters,
            this._physicalClearSkyProbeVerticalStepMeters
          );
        }
        world = new WorldRenderState(
          this._vsm ? VsmResources.create(this.device, this._vsm.capabilities, this._graphics.resource_accounting) : null,
          this._vsm && this._vsm.profile !== "shadow-disabled"
            ? new VsmDepthBoundsPass(this.device, this._graphics.resource_accounting)
            : null,
          physical
        );
      }
      this.worldStates.set(scene, world);
    }
    return world;
  }

  private presentFor(format: GPUTextureFormat): SurfacePresentPass {
    let present = this.presents.get(format);
    if (!present) {
      present = new SurfacePresentPass(
        this.device,
        format,
        format === "rgba16float" ? this._displayProfile : "sdr",
        this._graphics.resource_accounting
      );
      present.setToneMapping(this._displayToneMapping);
      present.setExposure(this.presentationExposure);
      this.presents.set(format, present);
    }
    return present;
  }

  private targetContext(view: View): GPUCanvasContext | null {
    const target = view.target;
    if ("getCurrentTexture" in target) {
      return target as GPUCanvasContext;
    }
    if ("getContext" in target) {
      const context = target.getContext("webgpu") as GPUCanvasContext | null;
      if (!context) {
        throw new Error("View target has no WebGPU context");
      }
      return context;
    }
    return null;
  }

  private prepareScratchExtent(
    state: ViewRenderState,
    width: number,
    height: number,
    outputWidth: number,
    outputHeight: number
  ): void {
    const extent = `${width}/${height}/${outputWidth}/${outputHeight}`;
    if (state.scratchExtent === extent) {
      return;
    }
    if (state.scratchExtent) {
      this._graphics?.discardFrameScratch();
    }
    state.scratchExtent = extent;
  }

  private captureObservation(view: View, deferCanvasPresentation: boolean): ViewObservation {
    if (!this.ownedViews.has(view) || view.disposed || view.scene.disposed) {
      throw new Error("Render requires live Views owned by this Renderer");
    }
    if (this.staleTargets.get(view) === view.target) {
      throw new Error("View requires a replacement texture after device recovery");
    }
    this.observeScene(view.scene);
    this.staleTargets.delete(view);
    let state = this.viewStates.get(view);
    if (!state) {
      state =
        view === this.defaultView || (!this.defaultView && view === this.pendingDefaultView)
          ? this._defaultViewState
          : new ViewRenderState(
              this._graphics,
              this._initializationConfig!,
              this._defaultViewState,
              view,
              this.deviceEpoch
            );
      this.viewStates.set(view, state);
    }
    const context = this.targetContext(view);
    if (context && !this.configuredTargets.has(context)) {
      if (context !== this.context) {
        context.configure({ device: this.device, format: this._format, alphaMode: "opaque" });
      }
      this.configuredTargets.add(context);
    }
    const target = (context?.canvas ?? view.target) as {
      width: number;
      height: number;
      format?: GPUTextureFormat;
      usage?: number;
      sampleCount?: number;
      dimension?: string;
    };
    if (
      !context &&
      (target.sampleCount !== 1 ||
        target.dimension !== "2d" ||
        !(target.usage! & GPUTextureUsage.RENDER_ATTACHMENT))
    ) {
      throw new Error("View requires a single-sample 2D color render attachment");
    }
    const viewport = view.options.viewport ?? { x: 0, y: 0, width: target.width, height: target.height };
    if (viewport.x + viewport.width > target.width || viewport.y + viewport.height > target.height) {
      throw new RangeError("View viewport exceeds its target");
    }
    const isDefaultView =
      view === this.defaultView || (!this.defaultView && view === this.pendingDefaultView);
    const scale = isDefaultView ? this.resolutionScale : (view.options.renderScale ?? 1);
    const width = this.alignScaledDimension(viewport.width, scale);
    const height = this.alignScaledDimension(viewport.height, scale);
    planNativeExecutionBins(this.device.limits, { width, height, bins: [] });
    planNativeExecutionBins(this.device.limits, { width: viewport.width, height: viewport.height, bins: [] });
    const format = context?.getConfiguration()?.format ?? target.format!;
    if (!["bgra8unorm", "rgba8unorm", "rgba16float"].includes(format)) {
      throw new Error(`Unsupported View color format '${format}'`);
    }
    if (
      state.width !== width ||
      state.height !== height ||
      state.outputWidth !== viewport.width ||
      state.outputHeight !== viewport.height ||
      state.format !== format ||
      state.cutRevision !== view.cutRevision
    ) {
      state.invalidate();
    }
    if (
      state.width !== width ||
      state.height !== height ||
      state.outputWidth !== viewport.width ||
      state.outputHeight !== viewport.height
    ) {
      this.prepareScratchExtent(state, width, height, viewport.width, viewport.height);
      // Incompatible pixel histories cannot be used at the new extent. Retire
      // them before replacement allocation, while retaining the GI world.
      state.nativeTaa.releaseHistory();
      state.seed.releaseHistory();
      state.surface.releaseFrameResources();
      state.transparency.releaseFrameResources(state.lastFence);
      state.clouds.release(state.lastFence);
      state.reflection?.releaseHistory();
      const retirement = state.lastFence.then(() => {
        if (state.extentRetirement === retirement) {
          state.extentRetirement = null;
        }
      });
      state.extentRetirement = retirement;
      void retirement.catch(() => {
        this._deviceLost = true;
      });
    }
    state.width = width;
    state.height = height;
    state.outputWidth = viewport.width;
    state.outputHeight = viewport.height;
    state.renderScale = scale;
    state.temporalEnabled = view.options.temporal !== false;
    state.format = format;
    state.cutRevision = view.cutRevision;
    state.targets.resize(width, height, state.lastFence);
    const authored = view.camera;
    authored.update();
    const camera = state.camera;
    const previousProjection = [...camera.projectionMatrix];
    camera.copy(authored);
    camera.setWorldMatrix(authored.worldMatrix);
    if (view.options.autoAspect !== false) {
      camera.aspect = viewport.width / viewport.height;
    }
    camera.update();
    if (previousProjection.some((v, i) => v !== camera.projectionMatrix[i])) {
      state.invalidate();
    }
    if (
      (view.options.viewport || (context && deferCanvasPresentation)) &&
      (!state.output ||
        state.output.width !== viewport.width ||
        state.output.height !== viewport.height ||
        state.output.format !== format)
    ) {
      const previous = state.output;
      state.output = this.device.createTexture({
        label: "View/deferred output color",
        size: [viewport.width, viewport.height],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      state.trackOutput(state.output);
      if (previous) {
        state.retiredOutputs.add(previous);
        void state.lastFence.then(
          () => {
            state.destroyOutput(previous);
            state.retiredOutputs.delete(previous);
          },
          () => {}
        );
      }
    }
    if (!view.options.viewport && !(context && deferCanvasPresentation) && state.output) {
      const previous = state.output;
      state.output = null;
      state.retiredOutputs.add(previous);
      void state.lastFence.then(
        () => {
          state.destroyOutput(previous);
          state.retiredOutputs.delete(previous);
        },
        () => {}
      );
    }
    return {
      view,
      state,
      scene: view.scene,
      world: this.obtainWorldState(view.scene),
      authored,
      revision: view.revision,
      worldMatrix: Float64Array.from(authored.worldMatrix),
      projection: Float32Array.from(authored.projectionMatrix),
      configuration: this.frameConfiguration(),
      targetExtent: [target.width, target.height],
      sceneRevision: view.scene.changeRevision,
      lightRevision: view.scene.lights.version,
      environmentRevision: view.scene.physical_environment.revision,
      sourceRevision: view.scene.renderSourceRevision,
      weatherRevision: view.scene.physical_environment.weather.snapshot().revision,
      postProcessRevision: view.scene.postProcess.revision,
      sources: view.scene.sources.map((source) => [source, source.generation, source.revision] as const)
    };
  }

  private isLastVirtualTextureView(observation: ViewObservation, batch: ViewFrameBatch): boolean {
    const observations = batch.observations;
    for (let index = observations.length - 1; index >= 0; index--) {
      const next = observations[index]!;
      if (next === observation) {
        return true;
      }
      if (this._graphics.render_world_if_created?.runtime(next.scene)?.nativeMaterials?.usesVirtualTextures) {
        return false;
      }
    }
    return true;
  }

  private observationTarget(observation: ViewObservation, batch: ViewFrameBatch): GPUTexture {
    const context = this.targetContext(observation.view);
    const key = context ?? observation.view.target;
    let texture = batch.targets.get(key);
    if (!texture) {
      texture = context ? context.getCurrentTexture() : (observation.view.target as GPUTexture);
      batch.targets.set(key, texture);
    }
    return texture;
  }
  private observationOutput(observation: ViewObservation, batch: ViewFrameBatch): GPUTexture {
    return observation.state.output ?? this.observationTarget(observation, batch);
  }
  private encodeObservationOutput(observation: ViewObservation, batch: ViewFrameBatch): void {
    if (observation.state.output) {
      this.viewOutput.encode(
        batch.frame.command,
        observation.state.output!,
        this.observationTarget(observation, batch),
        observation.view.options.viewport ?? {
          x: 0,
          y: 0,
          width: observation.state.outputWidth,
          height: observation.state.outputHeight
        }
      );
    }
  }

  private frameConfiguration(): readonly unknown[] {
    return [
      this.fsr3_enabled,
      this.temporal_jitter_enabled,
      this.bloom_enabled,
      this._render_debug_view,
      this._shadowVisibilityEnabled,
      this._ambientOcclusionSettings,
      this._screenSpaceReflectionsSettings,
      this._globalIlluminationSettings,
      this._vsmSettings,
      this._displayToneMapping,
      this.presentationExposure,
      this._authoredBackgroundExposure,
      this._authoredBackgroundBlur,
      this.packed_visibility_sse_threshold,
      this.packed_visibility_motion_sse_scale,
      this.packed_visibility_periphery_sse_boost,
      this.packed_visibility_hzb_enabled,
      this.packed_visibility_current_hzb_late_recheck_enabled
    ];
  }

  /** Effective SSE for this view's frame: smooth motion SSE hold + linear decay back to steady state. */
  private geometrySseThreshold(view: View): number {
    const base = this.packed_visibility_sse_threshold * this.geometryOverflowScale();
    const scale = this.packed_visibility_motion_sse_scale;
    if (!(scale > 1)) {
      return base;
    }
    const movedAt = this._geometryLastMovedAt.get(view);
    if (movedAt === undefined) {
      return base;
    }
    const intensity = this._geometryMotionIntensity.get(view) ?? 0;
    const effectiveScale = 1 + (scale - 1) * intensity;
    if (!(effectiveScale > 1)) {
      return base;
    }
    const mult = computeSmoothMotionSseScale(
      effectiveScale,
      performance.now() - movedAt,
      this.packed_visibility_motion_hold_ms,
      this.packed_visibility_motion_decay_ms
    );
    return base * mult;
  }

  /** Once per frame: x1.5 on each newly observed overflow, x0.95 decay otherwise. */
  private geometryOverflowScale(): number {
    const frame = this._frame_count;
    if (frame === this._geometryOverflowFrame) {
      return this._geometryOverflowScale;
    }
    this._geometryOverflowFrame = frame;
    const serial = this._modelResidency?.streaming?.packetOverflowSerial ?? 0;
    if (serial !== this._geometryOverflowSerial) {
      this._geometryOverflowSerial = serial;
      this._geometryOverflowScale = Math.min(
        Math.max(1, this.packed_visibility_overflow_sse_max),
        this._geometryOverflowScale * 1.5
      );
    } else if (this._geometryOverflowScale > 1) {
      this._geometryOverflowScale = Math.max(1, this._geometryOverflowScale * 0.95);
    }
    return this._geometryOverflowScale;
  }

  private observationsCurrent(observations: readonly ViewObservation[]): boolean {
    const configuration = this.frameConfiguration();
    return observations.every((o) => {
      o.authored.update();
      const target = (this.targetContext(o.view)?.canvas ?? o.view.target) as {
        width: number;
        height: number;
      };
      return (
        !o.view.disposed &&
        o.configuration.every((value, index) => value === configuration[index]) &&
        o.targetExtent[0] === target.width &&
        o.targetExtent[1] === target.height &&
        o.view.revision === o.revision &&
        o.worldMatrix.every((v, i) => v === o.authored.worldMatrix[i]) &&
        o.projection.every((v, i) => v === o.authored.projectionMatrix[i]) &&
        o.scene.changeRevision === o.sceneRevision &&
        o.scene.lights.version === o.lightRevision &&
        o.scene.physical_environment.revision === o.environmentRevision &&
        o.scene.physical_environment.weather.snapshot().revision === o.weatherRevision &&
        o.scene.postProcess.revision === o.postProcessRevision &&
        !o.scene.disposed &&
        o.sourceRevision === o.scene.renderSourceRevision
      );
    });
  }

  render(scene: Scene, camera: PerspectiveCamera, timeDeltaSeconds?: number): boolean;
  render(views: View | readonly View[], timeDeltaSeconds?: number): boolean;
  render(
    input: Scene | View | readonly View[],
    camera?: PerspectiveCamera | number,
    timeDeltaSeconds = 1 / 60
  ): boolean {
    if (this._destroyed || this._deviceLost) {
      return false;
    }
    if (this._publicationEncoding) {
      return true;
    }
    if (typeof camera === "number") {
      timeDeltaSeconds = camera;
      camera = undefined;
    }
    if (!Number.isFinite(timeDeltaSeconds) || timeDeltaSeconds < 0) {
      throw new RangeError("Frame delta must be finite and nonnegative");
    }
    let views: readonly View[];
    if (input instanceof View) {
      views = [input];
    } else if (Array.isArray(input)) {
      views = input;
    } else {
      const scene = input as Scene;
      if (!camera) {
        throw new Error("render(scene, camera) requires a Camera");
      }
      if (this.defaultView?.scene === scene && this.defaultView.camera === camera) {
        this.pendingDefaultView?.dispose();
        this.pendingDefaultView = null;
        views = [this.defaultView];
      } else {
        if (
          !this.pendingDefaultView ||
          this.pendingDefaultView.scene !== scene ||
          this.pendingDefaultView.camera !== camera
        ) {
          this.pendingDefaultView?.dispose();
          this.pendingDefaultView = this.createView({
            scene,
            camera,
            target: this.context,
            fixedExposure: this.defaultFixedExposure
          });
        }
        views = [this.pendingDefaultView];
      }
    }
    if (views.length === 0) {
      return true;
    }
    if (this._ecpAutoAttach) {
      const primary = views[0]!;
      notifyAgentBridgeFrame(this, primary.scene, primary.camera);
    }
    if (new Set(views).size !== views.length) {
      throw new Error("A View cannot occur twice in one frame");
    }
    if (!this._frameCoordinator.canBeginFrame) {
      this._lastFrameDeferral = "gpu-completion";
      this._completionDeferredTicks++;
      this._frameCoordinator.deferFrame();
      return true;
    }
    if (this.pixel_ratio !== this.appliedPixelRatio) {
      this.resize(this._width, this._height);
    }
    // Reclaim idle texture/buffer/VT caches and clear stale VRAM pressure BEFORE
    // canRenderObservation admission checks so an early deferral never starves
    // cache reclamation in a circular wait.
    this.tickVramGovernor(this._frame_count, true);
    const observations = [...views]
      .sort((a, b) => a.id - b.id)
      .map((view) => this.captureObservation(view, views.length > 1));
    let pending = false;
    for (const scene of new Set(observations.map((o) => o.scene))) {
      const attached = this.releaseAttachments.get(scene);
      if (this.explicitPreparation.has(scene) || (attached?.pending && !attached.attachment)) {
        pending = true;
        continue;
      }
      if (this._preparingScenes.has(scene)) {
        pending ||= !this._graphics.render_world.runtime(scene);
        this._publications.get(scene)?.capturePublishedMotion(this._frame_count);
        continue;
      }
      const publication = this._publications.get(scene);
      if (publication?.error !== undefined) {
        if (!this._graphics.render_world.runtime(scene)) {
          throw publication.error;
        }
        // A rejected replacement leaves the committed world drawable. The
        // explicit prepare caller receives the failure and may retry it;
        // scenePreparation continues to expose it without retrying every frame.
        publication.capturePublishedMotion(this._frame_count);
        continue;
      }
      const runtime = this._graphics.render_world_if_created?.runtime(scene);
      const needsPublication = publication?.hasUnpublishedModels();
      const bootstrapPending = runtime?.nativeMaterials?.committedBootstrapShading === true;
      if (
        (publication && !publication.captureFields(this._frame_count)) ||
        (needsPublication && !bootstrapPending) ||
        (!publication && (scene.instanceCount || scene.hasModelInstances || scene.sources.length))
      ) {
        const firstView = !runtime && observations.filter((entry) => entry.scene === scene).length === 1
          ? observations.find((entry) => entry.scene === scene) : undefined;
        const admission = firstView ? new StartupViewAdmission(firstView.state.camera, 0) : undefined;
        this._budgetedStartupScenes.add(scene);
        if (!bootstrapPending || !needsPublication) {
          // Each publication rebuilds per-world state over every admitted
          // instance, so the batch count, not the model count, drives the
          // main-thread cost of streaming a large world in.
          const maxModels = runtime ? STREAMING_PUBLICATION_MODELS : undefined;
          const focusMatrix = observations.find((entry) => entry.scene === scene)?.state.camera.worldMatrix;
          if (publication && focusMatrix) {
            const matrix = focusMatrix;
            publication.streamingFocus = [matrix[12]!, matrix[13]!, matrix[14]!];
          }
          const preload = runtime !== undefined || admission !== undefined;
          void this.prepareScene(scene, preload, true, admission, maxModels).catch((error) => {
            this._sceneRefinement.get(scene)?.fail(error);
          });
        }
        pending ||= !runtime;
        publication?.capturePublishedMotion(this._frame_count);
      }
    }
    for (const observation of observations) {
      if (this.explicitPreparation.has(observation.scene)) {
        continue;
      }
      if (!this._graphics.render_world_if_created?.runtime(observation.scene) &&
          (this._preparingScenes.has(observation.scene) || this.explicitPreparation.has(observation.scene) ||
            this.releaseAttachments.get(observation.scene)?.pending)) {
        continue;
      }
      if (!this.canRenderObservation(observation)) {
        pending = true;
      }
      if (observation.state.output) {
        let ready = this.viewOutputReady.get(observation.state.format);
        if (!ready) {
          ready = { ready: false };
          this.viewOutputReady.set(observation.state.format, ready);
          const entry = ready;
          void this.viewOutput.prepare(observation.state.format).then(
            () => {
              entry.ready = true;
            },
            (error) => {
              entry.error = error;
            }
          );
        }
        if (ready.error !== undefined) {
          throw ready.error;
        }
        if (!ready.ready) {
          pending = true;
        }
      }
    }
    if (pending) {
      for (const observation of observations) {
        observation.state.reflection?.cancelHeldViewReservation();
      }
      this._lastFrameDeferral = "publication-ready";
      if (this._frameCoordinator.hasPendingTransactions) this.submitPreparationFrame();
      return true;
    }
    this._lastGovernorPreflightFrame = this._frame_count;
    return this.renderViewsFrame(observations, timeDeltaSeconds);
  }

  private tickVramGovernor(frameIndex: number, includeGeometryEviction: boolean): boolean {
    const streaming = includeGeometryEviction ? this._modelResidency?.streaming : undefined;
    return this._graphics.vram_governor.tick(frameIndex, {
      textureAllocator: this._graphics.allocator_textures,
      bufferAllocator: this._graphics.buffer_allocator_main,
      virtualTextures: this._graphics.texture_residency_if_created?.virtualTextures ?? undefined,
      frameCoordinator: this._frameCoordinator,
      evictColdGeometryPages: streaming
        ? (maxBytes, currentFrame) => {
            let retired = 0;
            streaming.forEachResidency((residency) => {
              const candidates = residency.selectEvictionCandidates(currentFrame, maxBytes, 2);
              for (const pageId of candidates) {
                residency.beginRetirePage(pageId);
                retired++;
              }
            });
            return retired;
          }
        : undefined
    });
  }

  private canRenderObservation(observation: ViewObservation): boolean {
    const { scene, state, world } = observation;
    this._lastPublicationGate=null;
    if (state.extentRetirement !== null) {
      this._lastFrameDeferral = "gpu-completion";
      this._frameCoordinator.deferFrame();
      return false;
    }
    const runtime = this._graphics.render_world_if_created?.runtime(scene);
    if (!runtime) {
      const source = scene.physical_environment.source;
      const cloudSnap = scene.physical_environment.weather.snapshot();
      const clouds = cloudSnap.enabled;
      const fog = scene.volumetrics.enabled;
      const key = `empty/cloudgrid-${cloudSnap.quality}/${cloudSnap.viewDivisor ?? CLOUD_VIEW_DIVISOR_DEFAULT}/${cloudSnap.viewPhaseStride ?? "auto"}/${clouds}/${world.identity}/${state.format}/${state.width}/${state.height}/${state.outputWidth}/${state.outputHeight}/${source}/${this.fsr3_enabled}/${this.bloom_enabled}/fog-${fog}/${scene.volumetrics.heightFog.localLighting}/weatherDiagnostics-${this.weatherDiagnosticsEnabled()}`;
      let entry = this.pipelineReadiness.get(state);
      if (entry?.key !== key) {
        entry = { key, ready: false, error: undefined as unknown };
        this.pipelineReadiness.set(state, entry);
        const pending = entry;
        const emptyCompileQueue = PipelineCompilationQueue.forDevice(this.device);
        emptyCompileQueue.armFirstUseObservation();
        const jobs = emptyCompileQueue.withScope(
          {
            caller: "RendererCore.canRenderObservation",
            phase: "scene-prepare",
            dependencies: this.initialPreparationJobIds
          },
          () => {
            const list: Promise<unknown>[] = [
              this.initialPipelinePreparation,
              state.seed.preparePipelines(),
              state.transparency.preparePipelines(),
              state.exposure.preparePipelines(),
              this.presentFor(state.format).preparePipelines(false)
            ];
            if (fog && scene.volumetrics.heightFog.localLighting) {
              list.push(state.localLights.ready);
            }
            list.push(
              this._environmentResolve.preparePipelines({
                physical: world.physical !== null,
                oit: false,
                masks: this.fsr3_enabled && observation.view.options.temporal !== false && clouds,
                clouds,
                fog: world.physical !== null && fog,
                rgbExtinction:fog&&fogUsesRgbExtinction(scene.volumetrics.snapshot()),
                diagnostic: this.weatherDiagnosticsEnabled()
              })
            );
            if (world.physical && clouds) {
              list.push(
                world.physical.clouds.prepare(),
                world.physical.ibl.prepareCloudPipelines(),
                state.clouds.prepare(this.weatherDiagnosticsEnabled())
              );
            }
            if (world.physical && fog && scene.volumetrics.heightFog.froxelEnabled) {
              list.push(
                state.fog.prepare({
                  shadows: false,
                  localLights: scene.volumetrics.heightFog.localLighting,
                  rgbExtinction:fogUsesRgbExtinction(scene.volumetrics.snapshot())
                })
              );
            }
            return list;
          }
        );
        if (world.physical) {
          jobs.push(world.physical.preparePipelines(), state.atmosphereView.preparePipelines());
        }
        if (source === "authored") {
          jobs.push(prepareAuthoredEnvironmentPipelines(this._graphics));
        }
        if (this.fsr3_enabled && observation.view.options.temporal !== false) {
          const upscale = state.width !== state.outputWidth || state.height !== state.outputHeight;
          jobs.push(state.nativeTaa.preparePipelines(upscale));
        }
        if (this.bloom_enabled) {
          jobs.push(this._bloom.preparePipelines());
        }
        void Promise.all(jobs).then(
          () => {
            pending.ready = true;
            if (!this._destroyed && !this._deviceLost) {
              this._frameCoordinator.onFrameAvailable.send0();
            }
          },
          (error) => {
            pending.error = error;
            if (!this._destroyed && !this._deviceLost) {
              this._frameCoordinator.onFrameAvailable.send0();
            }
          }
        );
      }
      if (entry.error !== undefined) {
        throw entry.error;
      }
      return entry.ready;
    }
    // Resolve all requested profiles before allowing a material snapshot to prepare.
    // Deferred Pass 2B natively renders all RGB/GI diagnostic modes (baseColor, normal, roughness,
    // giDiffuse..giProbeConfidence) with 0 ms shader switch; only VT mip/page/fallback modes need
    // Pass 1 fused surface diagnostic instrumentation.
    const surfaceDebugMode = nativeSurfaceDebugMode(this._render_debug_view);
    const requestedSurfaceDiagnostic =
      surfaceDebugMode !== 0 && !isNativeSurfaceRgbDebugMode(surfaceDebugMode);
    const requestedClouds = scene.physical_environment.weather.snapshot().enabled;
    const surfaceWeatherSnap = scene.weather.snapshot();
    const requestedSurfaceWeather =
      surfaceWeatherSnap.enabled &&
      surfaceWeatherSnap.controls.surfaceWeatherEnabled &&
      (surfaceWeatherSnap.surface.wetness > 1e-4 ||
        surfaceWeatherSnap.surface.puddleLevel > 1e-4 ||
        surfaceWeatherSnap.surface.snowAccumulation > 1e-4);
    const requestedFog = scene.volumetrics.enabled;
    const requestedFroxelFog = requestedFog && scene.volumetrics.heightFog.froxelEnabled;
    const requestedFogShadows = scene.volumetrics.heightFog.shadows;
    const requestedFogLocalLighting = scene.volumetrics.heightFog.localLighting;
    const requestedVsmFilter = this._vsmSettings.filterMode;
    const requestedAo = ambientOcclusionConsumer(this._ambientOcclusionSettings);

    runtime.nativeMaterials!.setSurfaceDiagnostic(requestedSurfaceDiagnostic);
    runtime.nativeMaterials!.setCloudProfile(requestedClouds);
    runtime.nativeMaterials!.setSurfaceWeatherProfile(requestedSurfaceWeather);
    runtime.nativeMaterials!.setHasImpostorsProfile(
      runtime.hasImpostors && this._graphics.impostorAtlas.hasLayers
    );
    runtime.nativeMaterials!.setFogProfile(requestedFog,requestedFog&&fogUsesRgbExtinction(scene.volumetrics.snapshot()));
    runtime.nativeMaterials!.setLocalLights(
      runtime.nativeMaterials!.hasLit && this.sceneHasDirectLights(scene)
    );
    runtime.nativeMaterials!.setVsmFilterProfile(requestedVsmFilter);
    runtime.nativeMaterials!.setAmbientOcclusionProfile(requestedAo);
    const reflectionSettings = this._screenSpaceReflectionsSettings;
    const reflectionEnabled =
      reflectionSettings.enabled &&
      reflectionSettings.strength > 0 &&
      runtime.nativeMaterials!.hasOpaqueLit &&
      runtime.instanceCount > 0;
    const native = runtime.nativeMaterials!;
    const reflectionRetirementBlocksRequested =
      reflectionEnabled && state.reflectionRetirement !== null && !native.bootstrapShading;
    native.setReflectionProfile(reflectionEnabled ? "base-coat" : "off");
    const upgrading = native.committedBootstrapShading && native.fullUpgradePublication !== undefined;
    let allowFullUpgrade = !upgrading;
    if (upgrading) {
      if (reflectionEnabled && state.reflectionError !== undefined) throw state.reflectionError;
      if (reflectionEnabled && state.reflection === null && state.reflectionRetirement === null) {
        this.startReflectionPreparation(state, scene);
      }
      allowFullUpgrade = (!reflectionEnabled || (state.reflection !== null && state.reflectionRetirement === null)) &&
        this.canPreparePipelines(runtime, scene, state, world, true);
    }
    const nativeReady = native.canPrepareFrame(allowFullUpgrade);
    if (!nativeReady) {
      this.observePendingWakeup(native.pendingCandidateTask);
    }
    if (!nativeReady && !native.activeSnapshotReady) {
      this._lastPublicationGate=Object.freeze({kind:"native-no-active-snapshot",pendingTask:native.pendingCandidateTask!=null,allowFullUpgrade});
      state.activeFallbackHotToggles = null;
      this.startFullSurfaceUpgrade(scene, runtime);
      this._lastFrameDeferral = "publication-ready";
      return false;
    }
    if (native.bootstrapShading && !native.activeSnapshotReady && scene.physical_environment.source !== "physical") {
      this._lastPublicationGate=Object.freeze({kind:"native-bootstrap-authored",pendingTask:native.pendingCandidateTask!=null,allowFullUpgrade});
      state.activeFallbackHotToggles = null;
      this.startFullSurfaceUpgrade(scene, runtime);
      this._lastFrameDeferral = "publication-ready";
      return false;
    }
    let reflectionReadyForRequested = true;
    let reflectionDeferral: "gpu-completion" | "publication-ready" | null = null;
    if (reflectionEnabled && !native.bootstrapShading) {
      const adaptiveReflRes = this.resolveReflectionResolutionForState(state);
      const reflectionLobes = native.reflectionProfile === "base" ? 1 : 2;
      if (state.reflectionError !== undefined) throw state.reflectionError;
      if (reflectionRetirementBlocksRequested) {
        reflectionReadyForRequested = false;
        reflectionDeferral = "gpu-completion";
      } else if (state.reflection === null) {
        this.startReflectionPreparation(state, scene);
        reflectionReadyForRequested = false;
        reflectionDeferral = "publication-ready";
      } else {
        const diagnostic =
          this._reflectionDebugLobe < reflectionLobes &&
          sssrDiagnosticMode(this._render_debug_view) !== undefined;
        const signalCapture =
          this._reflectionDebugLobe < reflectionLobes &&
          sssrSignalCaptureMode(this._render_debug_view) !== undefined;
        // Prepare the complete bounded shared optical workset from the last
        // published actual source before entering a new View transaction.
        // It is only a capacity/PSO reservation; actual shading still validates
        // the new current world command, material and ray identities.
        const previousOptical=world.worldQuery?.currentSnapshot;
        if(previousOptical?.ready&&previousOptical.epochsConsistent&&previousOptical.fullMaterials?.materials.secondaryExact){
          const pe=scene.physical_environment;
          const hasSources=scene.lights.elements.length>0||secondaryDirectEnvironmentDemand(pe.source,pe.solarEnabled,pe.sunIrradiance);
          const previewMediumBounds = previousOptical.fullMaterials.materials.secondaryDielectric
            ? currentSecondaryMediumBounds(runtime, this._graphics.gpu_scene)
            : undefined;
          const reservation=state.reflection.reserveSharedTransport(
            previousOptical,
            state.secondaryTransport,
            state.width,
            state.height,
            adaptiveReflRes,
            requestedFog,
            hasSources,
            diagnostic,
            signalCapture,
            previewMediumBounds,
            !this._globalIlluminationSettings.enabled || !native.giConsumed || world.gi?.cost.worldReady===true
          );
          if(reservation==="pending-dependency"){
            const tasks=state.secondaryTransport.reflectionReservationTasks(previousOptical,requestedFog,hasSources);
            const q=previousOptical.query,m=previousOptical.fullMaterials?.materials;
            this._lastPublicationGate=Object.freeze({kind:tasks.length?"reflection-reservation-task":"reflection-current-publication-needed",pendingTasks:tasks.length,previousReady:previousOptical.ready,previousCommandClosed:previousOptical.command.closed,previousEpochsConsistent:previousOptical.epochsConsistent,previousLease:previousOptical.epochs.leaseSerial,queryValid:q?.valid??false,standaloneReady:q?.standaloneTraceReady??false,solidSpawnReady:q?.solidSpawnTraceReady??false,materialValid:m?.valid??false,materialExact:m?.secondaryExact??false,dielectric:m?.secondaryDielectric??false,requiresLocal:hasSources,medium:requestedFog,sharedCapacity:state.secondaryTransport.capacity,reservedChunk:state.reflection.reservedReflectionChunkSize});
            if(tasks.length){
              for(const task of tasks)this.observePendingWakeup(task);
              state.activeFallbackHotToggles=null;
              this._lastFrameDeferral="publication-ready";
              return false;
            }
            // No reservation work can settle a stale immutable previous
            // snapshot. Allow the next actual command to republish it;
            // current frame preparation/encoding independently denies any
            // unavailable exact optical source and retains pending demand.
          }
          if (reservation === "pending-budget") {
            // Defer frame progression ONLY when a concrete asynchronous budget
            // recovery event (retiring fence, in-flight reservation, or in-flight
            // frame) exists to wake the coordinator; never deadlock on static exhaustion.
            const recoveryTasks: Promise<unknown>[] = [
              ...state.reflection.budgetRecoveryTasks(),
              ...state.secondaryTransport.budgetRecoveryTasks()
            ];
            const governorWakeup = this._graphics.vram_governor.waitForBudgetRecovery();
            if (governorWakeup) {
              recoveryTasks.push(governorWakeup);
            }
            if (recoveryTasks.length > 0 || this._frameCoordinator.inFlightCount > 0) {
              for (const task of recoveryTasks) {
                this.observePendingWakeup(task);
              }
              state.activeFallbackHotToggles = null;
              this._lastFrameDeferral = "gpu-completion";
              return false;
            }
          }
        }
        if (
          !state.reflection.canAdmit(
            state.width,
            state.height,
            diagnostic,
            reflectionLobes,
            signalCapture,
            adaptiveReflRes,world.worldQuery?.currentSnapshot?.fullMaterials?.materials.hasSourceHeight===true,true,world.worldQuery?.currentSnapshot?.fullMaterials?.materials.secondaryExtended===true,true
          )
        ) {
          reflectionReadyForRequested = false;
          reflectionDeferral = "gpu-completion";
        }
      }
    }
    const surfaceReady = state.surface.canPrepareFrame();
    // Only invoke requested pipeline preparation once the candidate publication is ready so descriptor() never reads a preparing publication.
    const requestedPipelinesReady = nativeReady ? this.canPreparePipelines(runtime, scene, state, world) : false;
    if (nativeReady && reflectionReadyForRequested && surfaceReady && requestedPipelinesReady) {
      state.activeFallbackHotToggles = null;
      if (!native.bootstrapShading) {
        this.readyRequestedHotToggles.set(state,{
          runtimeHandle: runtime.instanceHandle,
          worldIdentity: world.identity,
          format: state.format,
          debug: this._render_debug_view,
          cloudsEnabled: requestedClouds,
          fogEnabled: requestedFog,
          froxelFogActive: requestedFroxelFog,
          fogShadows: requestedFogShadows,
          fogLocalLighting: requestedFogLocalLighting,
          reflectionEnabled,
          surfaceDiagnostic: requestedSurfaceDiagnostic,
          surfaceWeather: requestedSurfaceWeather,
          ambientOcclusion: requestedAo,
          vsmFilter: requestedVsmFilter
        });
      }
      return true;
    }
    // Zero-freeze hot-toggle fallback: keep rendering the previously ready active snapshot
    // while clouds / fog / froxel / SSSR PSOs compile asynchronously in the background.
    const fb = state.lastReadyHotToggles;
    if (
      fb !== null &&
      native.activeSnapshotReady &&
      surfaceReady &&
      fb.runtimeHandle === runtime.instanceHandle &&
      fb.worldIdentity === world.identity &&
      fb.format === state.format &&
      fb.debug === this._render_debug_view &&
      fb.surfaceDiagnostic === requestedSurfaceDiagnostic &&
      fb.surfaceWeather === requestedSurfaceWeather &&
      fb.ambientOcclusion === requestedAo &&
      fb.vsmFilter === requestedVsmFilter &&
      native.committedClouds === fb.cloudsEnabled &&
      native.committedFog === fb.fogEnabled &&
      native.committedAmbientOcclusion === fb.ambientOcclusion &&
      native.committedVsmFilter === fb.vsmFilter &&
      native.committedSurfaceWeather === fb.surfaceWeather &&
      native.committedSurfaceDiagnostic === fb.surfaceDiagnostic &&
      ((native.committedReflectionProfile !== "off") === fb.reflectionEnabled || !native.hasOpaqueLit)
    ) {
      // OFF is allowed to consume the old committed material data through a genuinely ready
      // no-reflection environment PSO. All other previous-frame requirements remain qualified;
      // the optical graph no longer owns/encodes the retired reflection runtime.
      if (!reflectionEnabled && fb.reflectionEnabled && state.surface.canUseReflectionOffFallback() &&
          this.canPreparePipelines(runtime, scene, state, world, false, fb)) {
        state.reflection?.cancelHeldViewReservation();
        state.activeFallbackHotToggles = { ...fb, reflectionEnabled: false };
        return true;
      }
      let fbReflectionReady = true;
      if (fb.reflectionEnabled) {
        const adaptiveReflRes = this.resolveReflectionResolutionForState(state);
        const fbProfile = native.committedReflectionProfile;
        const fbLobes = fbProfile === "base" ? 1 : 2;
        const fbDiag =
          this._reflectionDebugLobe < fbLobes &&
          sssrDiagnosticMode(this._render_debug_view) !== undefined;
        const fbCapture =
          this._reflectionDebugLobe < fbLobes &&
          sssrSignalCaptureMode(this._render_debug_view) !== undefined;
        fbReflectionReady =
          state.reflectionRetirement === null &&
          state.reflection !== null &&
          state.reflection.canAdmit(
            state.width,
            state.height,
            fbDiag,
            fbLobes,
            fbCapture,
            adaptiveReflRes,world.worldQuery?.currentSnapshot?.fullMaterials?.materials.hasSourceHeight===true,true,world.worldQuery?.currentSnapshot?.fullMaterials?.materials.secondaryExtended===true,true
          );
      }
      if (fbReflectionReady && this.canPreparePipelines(runtime, scene, state, world, false, fb)) {
        if (!fb.reflectionEnabled) {
          state.reflection?.cancelHeldViewReservation();
        }
        state.activeFallbackHotToggles = fb;
        return true;
      }
    }
    state.reflection?.cancelHeldViewReservation();
    state.activeFallbackHotToggles = null;
    if (!nativeReady) {
      this._lastPublicationGate=Object.freeze({kind:"native-candidate",pendingTask:native.pendingCandidateTask!=null,activeSnapshotReady:native.activeSnapshotReady,allowFullUpgrade});
      this.startFullSurfaceUpgrade(scene, runtime);
      this._lastFrameDeferral = "publication-ready";
      return false;
    }
    if (!reflectionReadyForRequested) {
      this._lastPublicationGate=Object.freeze({kind:"reflection-view-preparation",deferral:reflectionDeferral,retiring:state.reflectionRetirement!==null,ownerPresent:state.reflection!==null});
      this._lastFrameDeferral = reflectionDeferral ?? "publication-ready";
      if (reflectionDeferral === "gpu-completion") {
        this._frameCoordinator.deferFrame();
      }
      return false;
    }
    this._lastPublicationGate=Object.freeze({kind:"surface-or-pipeline",nativeReady,surfaceReady,requestedPipelinesReady,reflectionReadyForRequested});
    this._lastFrameDeferral = "publication-ready";
    this._publicationDeferredTicks++;
    return false;
  }

  private startFullSurfaceUpgrade(scene: Scene, runtime: GpuRenderWorldRuntime): void {
    const native = runtime.nativeMaterials!;
    const compileQueue = PipelineCompilationQueue.forDevice(this.device);
    compileQueue.armFirstUseObservation();
    const upgrade = compileQueue.withScope(
      {
        caller: "RendererCore.startFullSurfaceUpgrade",
        phase: "material-upgrade",
        dependencies:
          this.scenePreparationJobIds.length > 0
            ? this.scenePreparationJobIds
            : this.initialPreparationJobIds
      },
      () => native.beginFullUpgrade()
    );
    if (upgrade === undefined) return;
    this.startScenePipelinePrewarm(scene, false);
    void upgrade.then(() => {
      if (this._destroyed || this._deviceLost ||
          this._graphics.render_world_if_created?.runtime(scene)?.nativeMaterials !== native) return;
      const error = native.fullUpgradeError;
      if (error !== undefined) {
        this._sceneRefinement.get(scene)?.fail(error);
        console.error("Native Surface upgrade failed", error);
      }
      this._frameCoordinator.onFrameAvailable.send0();
    }).catch((error) => {
      console.error("Native Surface upgrade failed", error);
    });
  }

  /** Cold work can be pending while effect pipelines prevent rendering. This
   * is a real frame-owned maintenance/publication batch, not an empty submit or
   * a private geometry queue. No View history/sample advances without a render. */
  private submitPreparationFrame(): void {
    const frame = this._frameCoordinator.beginFrame(this._frame_count, "Renderer/visibility-frame");
    try {
      GeometryProductBytePool.prepareDeviceFrame(this.device, frame.command);
      this._graphics.encodeFrameMaintenance(frame.command);
      frame.command.observeSubmission({
        submitted: () => {
          this._frame_count++;
        },
        aborted: () => {},
        failed: () => {
          this._deviceLost = true;
        }
      });
      this._frameCoordinator.submitFrame(frame);
    } catch (error) {
      if (!frame.command.closed) this._frameCoordinator.abortFrame(frame, error);
      throw error;
    }
  }

  private renderFrame(
    observation: ViewObservation,
    batch: ViewFrameBatch,
    timeDeltaSeconds: number
  ): boolean {
    const { view: descriptor, scene, state, world } = observation;
    const camera = state.camera;
    const runtime = this._graphics.render_world_if_created?.runtime(scene);
    if (!runtime) {
      if (batch.observations[0] === observation && this.startup.firstFullOpticalCompletedAtMs === null) this.startupOpticalSession = null;
      return this.renderEmptyScene(observation, batch, timeDeltaSeconds);
    }
    let fb = state.activeFallbackHotToggles;
    const reflectionSettings = this._screenSpaceReflectionsSettings;
    const firstWorldView = !batch.worlds.has(scene);
    batch.worlds.add(scene);
    if (state.historyRuntime?.instanceHandle !== runtime.instanceHandle) {
      state.sceneEpoch++;
    }
    state.historyRuntime = runtime;
    if (world.runtime?.instanceHandle !== runtime.instanceHandle) {
      world.sceneEpoch++;
      world.vsmInitialConverged = false;
    }
    world.runtime = runtime;
    const frameIndex = this._frame_count;
    const sampleIndex = state.frameCount;
    const firstFrame = this.startup.firstSubmittedAtMs === null;
    const firstPrepareStartedAt = firstFrame ? performance.now() : 0;
    const streaming = this._modelResidency?.streaming;
    if (streaming) {
      const previous = this._streamingCameraMatrices.get(descriptor);
      const current = previous ?? new Float32Array(STREAMING_CAMERA_WORDS);
      const motionIntensity = streamingCameraMotionIntensity(previous, camera);
      const cameraState = streamingCameraState(previous, camera, current);
      this._streamingCameraMatrices.set(descriptor, current);
      if (motionIntensity > 0) {
        const prevInt = this._geometryMotionIntensity.get(descriptor) ?? 0;
        this._geometryMotionIntensity.set(descriptor, Math.max(motionIntensity, prevInt * 0.85));
        this._geometryLastMovedAt.set(descriptor, performance.now());
      } else if (cameraState === "stable") {
        const prevInt = this._geometryMotionIntensity.get(descriptor) ?? 0;
        if (prevInt > 0) {
          this._geometryMotionIntensity.set(descriptor, prevInt < 0.02 ? 0 : prevInt * 0.85);
        }
      }
      streaming.updatePressure(
        {
          cameraState,
          frameTimeMs: this._budgetedStartupScenes.has(scene)
            ? Math.max(0, timeDeltaSeconds * 1000) : undefined
        },
        frameIndex,
        descriptor,
        scene
      );
    }
    const frame = batch.frame;
    const command = frame.command;
    command.diagnostics?.setGeometryProductPath(runtime.virtualGeometry !== null);
    let firstCompletionJob: ReturnType<typeof this.devtools.beginObservedJob> = null;
    let feedbackJob: ReturnType<typeof this.devtools.beginObservedJob> = null;
    let viewPrepare: AsyncSampleTicket | null | undefined = null;
    // Geometry header semantics are enabled per real producer in Stage 3.
    const sampleGeometryCounters = command.diagnostics?.geometryCountersEnabled ?? false;
    let temporalActive = false;
    let activeHzb: HierarchicalZBuffer | null = null;
    let environmentGeneration: number | null | undefined;
    const temporalPolicy = frameTemporalPolicy({
      internalWidth: state.width,
      internalHeight: state.height,
      outputWidth: state.outputWidth,
      outputHeight: state.outputHeight,
      fsr3Enabled: this.fsr3_enabled && descriptor.options.temporal !== false
    });
    const cameraCut = state.resetPending || state.worldBaseline !== world.motionRevision;
    let cameraChanged = false;
    let localLightWork: LocalLightWorkFrame | null = null;
    batch.aborts.push((cause) => {
      this.devtools.endObservedJob(firstCompletionJob, "failed", String(cause));
      this.devtools.endObservedJob(feedbackJob, "failed", String(cause));
      if (temporalActive) {
        try {
          state.temporal.abort(sampleIndex);
        } catch (abortError) {
          console.error("Temporal abort failed after render error", abortError);
        }
      }
      activeHzb?.invalidate("explicit");
      state.reflection?.cancelHeldViewReservation();
      state.nativeTaa.abort();
      abortCaptureTaps(["present.input"]);
      state.seed.abort();
      state.surface.abort();
      if (localLightWork !== null) {
        state.localLights.abort(localLightWork);
      }
      state.exposure.abort();
      if (firstWorldView && environmentGeneration !== undefined && environmentGeneration !== null) {
        try {
          world.physical?.abort(environmentGeneration);
        } catch (abortError) {
          console.error("Environment abort failed after render error", abortError);
        }
      }
    });
    try {
      // Include publication failures in the same frame abort boundary.
      if (!batch.devicePrepared.has(this.device)) {
        const bankGrew = GeometryProductBytePool.prepareDeviceFrame(this.device, command);
        if (bankGrew && batch.heavyEvent === null) {
          batch.heavyEvent = "bank-growth";
        }
        this._graphics.encodeFrameMaintenance(command);
        this.tickVramGovernor(
          frameIndex,
          streaming !== null &&
            streaming !== undefined &&
            this._lastGovernorPreflightFrame !== frameIndex
        );
        batch.devicePrepared.add(this.device);
      }
      const publishedGeometryPages =
        streaming && !batch.devicePrepared.has(streaming) && batch.heavyEvent !== "bank-growth"
          ? streaming.preparePublication(command, performance.now(), frameIndex)
          : 0;
      if (streaming) {
        batch.devicePrepared.add(streaming);
      }
      if (publishedGeometryPages > 0 && batch.heavyEvent === null) {
        batch.heavyEvent = "vg-vt-upload";
      }
      command.diagnostics?.add(RendererMetric.PublishedGeometryPages, publishedGeometryPages);
      const materialPublication = runtime.nativeMaterials!;
      const willSwitchPso = firstWorldView && !fb && materialPublication.hasReadyCandidateSwitch();
      const allowPsoSwitch = !fb && batch.heavyEvent === null;
      const coverageChanged = firstWorldView ? materialPublication.prepareFrame(command, allowPsoSwitch) : false;
      if(willSwitchPso&&allowPsoSwitch&&batch.heavyEvent===null)batch.heavyEvent="pso-switch";
      // Select material publication BEFORE any View consumes its shader
      // profile. Bank growth / VG uploads already chose the heavy event;
      // geometry field patches below do not select native material PSOs.
      // The heavy-event mutex can keep the ready committed material
      // publication even though preflight inspected a ready candidate.
      // All reflection consumers must use the selected PREPARED snapshot;
      // subsequent Views in this command observe that same publication.
      const materialSwitchDeferred=materialPublication.hasReadyCandidateSwitch()&&materialPublication.revision===materialPublication.committedRevision;
      const bootstrapShading=materialPublication.bootstrapShading;
      // A late heavy-event deferral retains the same actual previously
      // rendered View profile (rather than a preflight candidate).
      if(materialSwitchDeferred&&fb===null){
        const previous=state.lastReadyHotToggles;
        if(previous&&previous.runtimeHandle===runtime.instanceHandle&&previous.worldIdentity===world.identity&&previous.format===state.format&&previous.debug===this._render_debug_view&&
          previous.cloudsEnabled===materialPublication.committedClouds&&previous.fogEnabled===materialPublication.committedFog&&
          previous.ambientOcclusion===materialPublication.committedAmbientOcclusion&&previous.vsmFilter===materialPublication.committedVsmFilter&&
          ((materialPublication.committedReflectionProfile!=="off")===previous.reflectionEnabled||!materialPublication.hasOpaqueLit))fb=previous;
      }
      const requestedReflectionEnabled=!bootstrapShading&&reflectionSettings.enabled&&reflectionSettings.strength>0&&materialPublication.hasOpaqueLit&&runtime.instanceCount>0;
      const selectedReflectionProfile=materialPublication.reflectionProfile;
      const reflectionEnabled=fb?fb.reflectionEnabled:!materialPublication.bootstrapShading&&
        materialPublication.hasOpaqueLit&&runtime.instanceCount>0&&selectedReflectionProfile!=="off";
      if (!reflectionEnabled) {
        state.reflection?.cancelHeldViewReservation();
      }
      const reflectionProfile=reflectionEnabled?selectedReflectionProfile:"off";
      const desiredAo=this._ambientOcclusionSettings;
      const selectedAoProfile=materialPublication.ambientOcclusionProfile;
      const retainedAo=this.committedAoFrameSettings.get(state)??this.lastCommittedAoFrameSettings;
      let ambientOcclusion=bootstrapShading||selectedAoProfile==="off"?{...desiredAo,enabled:false}:desiredAo;
      if(!bootstrapShading&&selectedAoProfile!=="off"&&ambientOcclusionConsumer(ambientOcclusion)!==selectedAoProfile){
        if(!retainedAo||ambientOcclusionConsumer(retainedAo)!==selectedAoProfile)throw new Error("Retained native AO publication has no committed matching settings");
        ambientOcclusion=retainedAo;
      }
      const ambientOcclusionKey=!bootstrapShading&&materialPublication.hasOpaqueLit?ambientOcclusionContentKey(ambientOcclusion):null;
      const requestedCloudsEnabled = !bootstrapShading && scene.physical_environment.weather.snapshot().enabled;
      const requestedFogEnabled = !bootstrapShading && scene.volumetrics.enabled;
      const cloudsEnabled = fb ? fb.cloudsEnabled : materialSwitchDeferred?materialPublication.committedClouds:requestedCloudsEnabled;
      const fogEnabled = fb ? fb.fogEnabled : materialSwitchDeferred?materialPublication.committedFog:requestedFogEnabled;
      const froxelFogActive = fb ? fb.froxelFogActive : fogEnabled && scene.volumetrics.heightFog.froxelEnabled;
      const precipFlags = this.scenePrecipitationFlags(scene);
      const precipitationOcclusionEnabled = !bootstrapShading && precipFlags.occlusionEnabled;
      const precipitationEnabled = !bootstrapShading && precipFlags.precipitationEnabled;
      const lightningBoltEnabled =
        !bootstrapShading && precipFlags.lightningBoltActive && state.lightningBolt.isPipelinePrepared;
      const environmentSourceKey = `${cloudsEnabled}/${fogEnabled}/${scene.physical_environment.source}/${scene.physical_environment.solarEnabled}/${scene.physical_environment.aerialPerspectiveEnabled}`;
      if (state.environmentSourceKey !== environmentSourceKey) {
        state.invalidate();
        state.reflection?.invalidate();
      }
      if (bootstrapShading !== state.bootstrapShading) {
        state.temporal.histories.invalidateNames(["color"], "explicit");
        state.nativeTaa.invalidate();
        state.reflection?.invalidate();
      }
      const weatherSnapEarly = scene.weather.snapshot();
      const lightningFlashActive =
        weatherSnapEarly.enabled &&
        weatherSnapEarly.controls.lightningEnabled &&
        (weatherSnapEarly.lightning.active || weatherSnapEarly.lightning.envelope > 1e-4);
      const lightningEdgeOrActive = lightningFlashActive || state.lastLightningFlashActive;
      if (lightningEdgeOrActive) {
        state.lightningEpoch = (state.lightningEpoch + 1) >>> 0;
        state.temporal.histories.invalidateNames(["color"], "explicit");
        state.nativeTaa.invalidate();
        state.reflection?.invalidate();
        state.prevLit.invalidate();
      }
      batch.commits.push(() => {
        state.lastLightningFlashActive = lightningFlashActive;
      });
      const scenePrepare = command.diagnostics?.beginCpu(10);
      const canRetainColor =
        temporalPolicy === state.temporalPolicy &&
        temporalPolicy !== "bypass" &&
        state.nativeTaa.canRetainHistory(
          state.width,
          state.height,
          state.outputWidth,
          state.outputHeight
        );
      const preExposure: PreExposureContract = state.radiometry.beginFrame(
        world.physical === null ? 0 : scene.physical_environment.revision + 1
      );
      if (state.authoredCamera !== observation.authored) {
        cameraChanged = true;
        state.authoredCamera = observation.authored;
        state.cameraRevision++;
      }
      const frameJitter = state.temporal.begin({
        frameIndex: sampleIndex,
        jitterFrameIndex: Math.max(0, sampleIndex - state.samplePhaseBase),
        output: [state.outputWidth, state.outputHeight],
        internal: [state.width, state.height],
        cameraRevision: state.cameraRevision,
        sceneRevision: state.sceneEpoch,
        // Local Product/LOD/material changes are published as GPU facts; render
        // scale has its own domain and does not describe scene replacement.
        representationRevision: 0,
        lightRevision: `environment:${scene.physical_environment.revision}`,
        view: String(descriptor.id),
        renderScale: state.renderScale,
        featureRevision: Number(this.packed_visibility_hzb_enabled),
        formatRevision: 1,
        deviceRevision: this.deviceEpoch,
        preExposure,
        temporalEnabled: temporalPolicy !== "bypass",
        nssEnabled: false,
        taaJitter: this.temporalJitterActive && descriptor.options.jitter !== false ? undefined : [0, 0]
      });
      temporalActive = true;
      command.diagnostics?.temporal(state.temporal.histories.revision("identity"), frameIndex);
      if (!canRetainColor) {
        state.temporal.histories.invalidateNames(["color"], "internal-resize");
      }

      state.targets.setFrameIndex(sampleIndex);
      const wantDepthHistory = temporalPolicy !== "bypass";
      const retiredPreviousDepth = state.targets.setDepthHistoryEnabled(
        this._graphics.textures,
        wantDepthHistory
      );
      if (retiredPreviousDepth !== null) {
        const retireFence = state.lastFence;
        void retireFence.then(
          () => {
            retiredPreviousDepth.destroy();
          },
          () => {
            retiredPreviousDepth.destroy();
          }
        );
      }
      const environmentSource =
        scene.physical_environment.source === "physical" && world.physical === null
          ? "none"
          : scene.physical_environment.source;
      if (environmentSource === "authored" && scene.lights.environment === undefined) {
        throw new Error("Authored environment source requires Scene.lights.environment");
      }
      if (firstWorldView) {
        const snapshot = batch.environmentSnapshots.get(scene)!;
        environmentGeneration = world.physical?.record(
          command.gpu_encoder,
          snapshot,
          (buffer, data) => command.writeBuffer(buffer, 0, data, 0, data.byteLength),
          fogEnabled || precipitationEnabled
        );
        batch.worldEnvironment.set(scene, environmentGeneration);
        batch.aborts.push(() => world.physical?.abortViews());
        batch.commits.push((fence) => world.physical?.commitViews(fence));
      } else {
        environmentGeneration = batch.worldEnvironment.get(scene);
      }
      const rawEnvSnap = batch.environmentSnapshots.get(scene)!;
      const viewEnvSnap =
        cloudsEnabled && rawEnvSnap.weather !== undefined && !rawEnvSnap.weather.enabled
          ? { ...rawEnvSnap, weather: { ...rawEnvSnap.weather, enabled: true } }
          : rawEnvSnap;
      const environmentView =
        world.physical?.selectView(
          command,
          viewEnvSnap,
          [camera.worldMatrix[12]!, camera.worldMatrix[13]!, camera.worldMatrix[14]!],
          !bootstrapShading && environmentSource === "physical" && runtime.nativeMaterials!.hasLit,
          state,
          cameraCut || cameraChanged || state.resetPending || lightningEdgeOrActive,
          state.atmosphereView,
          undefined,
          cloudsEnabled
        ) ?? null;
      const environment = this._environments.obtain(scene);
      const { activeSets, textureBankMask } = this.obtainShadingFacts(runtime);
      const hasLit = runtime.nativeMaterials!.hasLit;
      const prePatchCasterRevision = world.casterRevision;
      const patchResult =
        firstWorldView && !this._frameCoordinator.hasDeferredSceneTransaction
          ? (this._publications.get(scene)?.encodeFields(this._graphics.render_world, command) ??
            this._graphics.render_world.encodePendingPatch(scene, command))
          : null;
      if (firstWorldView) {
        const hasMoved = (patchResult?.transformCount ?? 0) > 0;
        batch.motion.set(scene, world.motionRevision + Number(hasMoved));
        batch.movingBounds.set(scene, hasMoved ? (patchResult?.movingWorldBounds ?? null) : null);
      }
      const hasCurrentWindConsumer=materialPublication.hasWindAnimated||scene.groundCoverSurface!==null&&scene.groundCoverLayers.some(l=>l.enabled);
      if (
        coverageChanged ||
        (firstWorldView && materialPublication.viewDependentCoverage) ||
        (patchResult !== null && patchResult.dirtyInstanceCount > 0)
      ) {
        const previousCasterRevision = world.casterRevision;
        if (previousCasterRevision >= 0xfffffffe) {
          throw new RangeError("VSM caster publication revision exhausted");
        }
        world.casterRevision = previousCasterRevision + 1;
        command.onAborted.addOne(() => {
          world.casterRevision = previousCasterRevision;
        });
      }
      let localVsmPlan: LocalVsmFramePlan | null = null;
      let localVsmShadowIdsChanged = false;
      if (firstWorldView) {
        let activeLocalCount = 0;
        let activeShadowedPunctualCount = 0;
        for (const light of scene.lights.elements) {
          const i = light.intensity;
          const col = light.color;
          if (i > 1e-5 && (col[0]! > 1e-5 || col[1]! > 1e-5 || col[2]! > 1e-5)) {
            if (light.type !== "directional") {
              activeLocalCount++;
              if (light.type !== "rect-area" && light.casts_shadow) {
                activeShadowedPunctualCount++;
              }
            }
          }
        }
        let localVsmPipelinesReady = true;
        if (
          !bootstrapShading &&
          hasLit &&
          this._vsmSettings.localShadowsEnabled &&
          activeShadowedPunctualCount > 0 &&
          this._localVsmPass &&
          !this._localVsmPass.pipelinesReady
        ) {
          localVsmPipelinesReady = false;
          PipelineCompilationQueue.forDevice(this.device).withScope(
            {
              caller: "RendererCore.localVsm",
              phase: "runtime-demand",
              dependencies: this.scenePreparationJobIds
            },
            () => {
              void this._localVsmPass
                .preparePipelines()
                .then(() => this._frameCoordinator.onFrameAvailable.send0())
                .catch(() => undefined);
            }
          );
        }
        // M2 Unified 2-Way Routing: when > 16 active local lights route to all-stochastic MegaLightsV2
        // with CWBVH-8 active, bypass Local VSM completely so 24-64 lights never thrash the 1024-slot
        // physical atlas or drop pages (<= 8 shadowed punctual lights retain deterministic Local VSM).
        const megaLightsOwnsAllShadows =
          !captureAmortizationOff("revert.m2-megalights-roofline") &&
          activeLocalCount > 16 &&
          !scene.volumetrics.enabled;
        const localVsmAllowed =
          !bootstrapShading &&
          hasLit &&
          this._shadowVisibilityEnabled &&
          this._vsmSettings.localShadowsEnabled &&
          !megaLightsOwnsAllShadows &&
          localVsmPipelinesReady &&
          world.vsm !== null &&
          world.vsm.profile !== "shadow-disabled" &&
          world.vsm.capabilities.localReservedSlots > 0;
        const localCasterRev = captureAmortizationOff("revert.vsm-local-dynamic-invalidation")
          ? prePatchCasterRevision
          : world.casterRevision;
        const localVsmPrepared = this._localVsmDirector.prepare(
          scene.lights,
          [camera.worldMatrix[12]!, camera.worldMatrix[13]!, camera.worldMatrix[14]!],
          localCasterRev >>> 0,
          {
            enabled: localVsmAllowed,
            raytracedShadowsEnabled:
              !bootstrapShading &&
              hasLit &&
              this._shadowVisibilityEnabled &&
              this._vsmSettings.localShadowsEnabled,
            filterMode: this._vsmSettings.localShadowFilterMode,
            normalBias: this._vsmSettings.localShadowNormalBias,
            maxLights: 8,
            maxFaces: 48
          }
        );
        localVsmPlan = localVsmPrepared.plan;
        localVsmShadowIdsChanged = localVsmPrepared.shadowIdsChanged;
        this._lastLocalVsmPlan = localVsmPlan;
        if (world.vsm !== null) {
          world.vsm.setLocalShadowActive(localVsmPlan.active);
        }
        if (!localVsmPlan.active && this._localVsmPass?.resources.isAllocated) {
          this._localVsmPass.releaseForIdle(command);
        }
      } else {
        localVsmPlan = this._lastLocalVsmPlan;
      }
      if (
        (!bootstrapShading && (hasLit || scene.volumetrics.enabled || scene.physical_environment.source === "authored")) &&
        firstWorldView
      ) {
        environment.lights.update(command, localVsmShadowIdsChanged, environmentSource === "authored");
      }
      if (scenePrepare) command.diagnostics!.endCpu(scenePrepare);
      viewPrepare = command.diagnostics?.beginCpu(11);
      const view = this._views.obtain(descriptor, environment, camera);
      view.selectGlobalWind(hasCurrentWindConsumer?this._graphics.windFieldForScene(scene):null);
      const width = state.width;
      const height = state.height;
      view.setViewportSize(width, height, state.lastFence);
      view.setJitter(frameJitter[0], frameJitter[1]);
      view.setUpscaleRatio(state.outputWidth / width, state.outputHeight / height);
      if (cameraCut || cameraChanged) {
        view.invalidateHistory();
      }
      view.update(command);
      state.lastJitteredProjection = Float32Array.from(view.gpu_camera_state.projectionMatrix);
      if (world.physical !== null) {
        state.atmosphereView.encode(command, {
          parameters: world.physical.parameters,
          luts: world.physical.luts,
          snapshot: batch.environmentSnapshots.get(scene)!,
          cameraPosition: [camera.worldMatrix[12]!, camera.worldMatrix[13]!, camera.worldMatrix[14]!],
          inverseViewProjection: view.gpu_camera_state.view_projection_matrix_inverse,
          environmentGeneration: world.physical.queryGeneration,
        });
        batch.aborts.push(() => state.atmosphereView.abort());
        batch.commits.push(() => state.atmosphereView.commit());
      }
      const giSettings = this._globalIlluminationSettings;
      let giFrame: GiRendererFrame | null = null;
      const giConsumed = giSettings.enabled && runtime.nativeMaterials!.giConsumed;
      const sceneProducts = this._publications.get(scene)?.products ?? [];
      const hasSceneProducts = sceneProducts.length > 0;
      const sunPe = scene.physical_environment;
      const hasSceneRefractive =
        (runtime.nativeMaterials?.hasRefractiveTransmission ?? false) && runtime.refractiveInstanceCount > 0;
      // Forward lit receivers are actual independent shadow-query consumers,
      // even when opaque GI is intentionally disabled. No additional world
      // generation or query when the actual publication has no such sources.
      const hasLitForwardQuery = !bootstrapShading&&
        runtime.nativeMaterials!.publication.transparentRoutes.some(route=>!route.unlit&&!route.refractive &&
          ((route.order==="oit"&&runtime.oitInstanceCount>0) ||
           (route.order==="separate"&&runtime.separateTranslucencyCount>0)));
      const forwardShadowDemand = hasLitForwardQuery&&this._shadowVisibilityEnabled&&environment.lights.hasShadowedLocalSources;
      const shadowsWantWorldQuery =
        !bootstrapShading &&
        this._shadowVisibilityEnabled &&
        hasLit &&
        ((world.physical !== null && sunPe.solarEnabled && sunPe.sunDirectionWorld[1]! > -0.15) ||
          forwardShadowDemand ||
          environment.lights.hasShadowedRectAreaLights ||
          environment.lights.hasArmedShadowedSpotSources ||
          (runtime.nativeMaterials!.hasDeferredIndependent && environment.lights.hasShadowedLocalSources) ||
          environment.lights.hasShadowedAuthoredRadiometry ||
          environment.lights.activeLocalLightIds.length > 8);
      const reflectionsWantWorldQuery = !bootstrapShading && reflectionEnabled && hasLit;
      const worldQueryDemand: WorldSceneQueryDemand = {
        gi: giConsumed,
        shadows: shadowsWantWorldQuery,
        glass: !bootstrapShading && hasSceneRefractive,
        fog: !bootstrapShading && froxelFogActive,
        reflections: reflectionsWantWorldQuery,
        secondaryExact:reflectionsWantWorldQuery||(giConsumed&&(hasLitForwardQuery||runtime.nativeMaterials?.hasDirectionalTransportSource===true))||(!bootstrapShading&&hasSceneRefractive),
        profile: giConsumed ? giSettings.profile : "quality"
      };
      const wantWorldQuery =
        !bootstrapShading && hasSceneProducts && hasActiveWorldSceneQueryConsumer(worldQueryDemand);
      if (world.worldQuery !== null && (!wantWorldQuery || world.worldQuery.retired)) {
        world.worldQuery.retire(world.lastFence);
        world.worldQuery = null;
      }
      let worldQuerySnapshot: WorldSceneQuerySnapshot | null = null;
      if (wantWorldQuery) {
        world.worldQuery ??= new WorldSceneQuery(
          this._graphics,
          () => this._modelResidency?.streaming ?? undefined
        );
        const queryDeps =
          this.scenePreparationJobIds.length > 0
            ? this.scenePreparationJobIds
            : this.initialPreparationJobIds;
        worldQuerySnapshot = PipelineCompilationQueue.forDevice(this.device).withScope(
          {
            caller: "RendererCore.worldQuery",
            phase: "gi-world",
            dependencies: queryDeps
          },
          () =>
            world.worldQuery!.encodeFrame(command, {
              runtime,
              products: sceneProducts,
              cameraPosition: [
                camera.worldMatrix[12]!,
                camera.worldMatrix[13]!,
                camera.worldMatrix[14]!
              ],
              trailingTransactions: this._frameCoordinator.hasPendingSceneTransactions,
              demand: worldQueryDemand,
              windOwner:view.globalWind,
              windSnapshot:scene.wind.snapshot(),
              pipelineDependencies: queryDeps
            })
        );
      }
      if (world.gi !== null && (!giConsumed || world.gi.retired)) {
        // No material consumes GI any more, or the owner retired on device loss: release it after
        // the last frame that used it and drop it, so a later frame rebuilds instead of binding a
        // retired owner. WorldSceneQuery remains alive if shadows/glass/fog/reflections still need it.
        world.gi.retire(world.lastFence);
        world.gi = null;
      }
      if (giConsumed) {
        // Never waits: the GI world is planned in the background and built by the
        // frames; the frame binds a neutral D until the GI owner is live.
        // R2.01: GI consumes the unified WorldSceneQuery owner instead of owning a private lease.
        world.gi ??= new GiRenderer(this._graphics, this.deviceEpoch, giSettings, () => world.worldQuery);
        const sun = scene.physical_environment;
        const sunDirection = sun.sunDirectionWorld;
        const sunLength = Math.hypot(sunDirection[0]!, sunDirection[1]!, sunDirection[2]!) || 1;
        const sunDirNorm: [number, number, number] = [
          sunDirection[0]! / sunLength,
          sunDirection[1]! / sunLength,
          sunDirection[2]! / sunLength
        ];
        const giSunIrradiance: [number, number, number] = !sun.solarEnabled
          ? [0, 0, 0]
          : environmentSource === "physical"
            ? physicalGroundSunIrradiance(sun.sunIrradiance, sunDirNorm[1])
            : [sun.sunIrradiance[0]!, sun.sunIrradiance[1]!, sun.sunIrradiance[2]!];
        giFrame = PipelineCompilationQueue.forDevice(this.device).withScope(
          {
            caller: "RendererCore.gi",
            phase: "gi-world",
            dependencies:
              this.scenePreparationJobIds.length > 0
                ? this.scenePreparationJobIds
                : this.initialPreparationJobIds
          },
          () =>
            world.gi!.prepareFrame({
              command,
              view,
              runtime,
              products: sceneProducts,
              worldQuery: worldQuerySnapshot,
              width,
              height,
              frameIndex,
              lights: environment.lights,
              authoredEnvironment: environmentSource === "authored" ? environment.lights.authoredIbl.views.radiance : null,
              physical: environmentSource === "physical" ? environmentView : null,
              sunDirection: sunDirNorm,
              sunIrradiance: giSunIrradiance,
              lightEpoch: environment.lights.publicationRevision,
              environmentEpoch:
                environmentSource === "authored"
                  ? (environment.lights.authoredIbl.publicationRevision | 0x80000000) >>> 0
                  : (((environmentGeneration ?? world.physical?.queryGeneration ?? 0) + state.lightningEpoch * 0x10000) & 0x7fffffff) >>> 0,
              resetHistory: cameraCut || cameraChanged || lightningEdgeOrActive,
              // Prepared transactions join this frame's submit and run their pre-finish work after GI.
              trailingTransactions: this._frameCoordinator.hasPendingSceneTransactions,
              sunShadowEnabled:
                environmentSource === "physical" &&
                sun.solarEnabled &&
                sunDirNorm[1] > -0.01 &&
                this._shadowVisibilityEnabled &&
                world.vsm !== null &&
                world.vsm.profile !== "shadow-disabled"
            })
        );
      }
      const giCouplingActive = giFrame !== null && giFrame.active;
      const effectiveGiAoSettings =
        captureAmortizationOff("revert.comp-single-ao") &&
        giSettings.shortRangeAoRadiusMeters === GLOBAL_ILLUMINATION_DEFAULTS.shortRangeAoRadiusMeters
          ? { ...giSettings, shortRangeAoRadiusMeters: 1.2 }
          : giSettings;
      const aoRadiusCoupling = giEffectiveAoRadiusMeters(
        ambientOcclusion.radiusMeters,
        giCouplingActive,
        effectiveGiAoSettings
      );
      const effectiveAmbientOcclusion =
        aoRadiusCoupling.farRadiusMeters > 0
          ? Object.freeze({ ...ambientOcclusion, radiusMeters: aoRadiusCoupling.radiusMeters })
          : ambientOcclusion;
      const effectiveAmbientOcclusionKey =
        ambientOcclusionKey === null
          ? null
          : aoRadiusCoupling.farRadiusMeters > 0
            ? `${ambientOcclusionKey}|${Math.fround(aoRadiusCoupling.radiusMeters / ambientOcclusion.metersPerWorldUnit)}|${Math.fround(aoRadiusCoupling.farRadiusMeters / ambientOcclusion.metersPerWorldUnit)}`
            : ambientOcclusionKey;
      const effectiveAmbientOcclusionChanged = effectiveAmbientOcclusionKey !== state.aoKey;
      const adaptiveReflRes = reflectionEnabled ? this.resolveReflectionResolutionForState(state) : reflectionSettings.reflectionResolution;
      // If the actual prepared profile retained the old route, keep its
      // last actually submitted positive settings, not the pending
      // request's OFF/zero strength. Conversely active OFF is not allowed
      // to advertise the new enabled candidate before its transaction.
      const retainedReflectionSettings=this.committedReflectionFrameSettings.get(state)??this.lastCommittedReflectionFrameSettings;
      const requestedReflectionOn=reflectionSettings.enabled&&reflectionSettings.strength>0;
      if(reflectionEnabled&&!requestedReflectionOn&&retainedReflectionSettings===null){
        throw new Error("Retained reflection publication has no committed positive settings");
      }
      const frameReflectionSettings=reflectionEnabled
        ? requestedReflectionOn?reflectionSettings:retainedReflectionSettings!
        : reflectionSettings.enabled?Object.freeze({...reflectionSettings,enabled:false,strength:0}):reflectionSettings;
      const effectiveReflectionSettingsBase = giEffectiveSssrSettings(
        frameReflectionSettings,
        giCouplingActive,
        giSettings
      );
      const effectiveReflectionSettings =
        effectiveReflectionSettingsBase.reflectionResolution === adaptiveReflRes
          ? effectiveReflectionSettingsBase
          : Object.freeze({ ...effectiveReflectionSettingsBase, reflectionResolution: adaptiveReflRes });
      const effectiveReflectionColorKey = reflectionEnabled
        ? `${screenSpaceReflectionsHistoryKey(effectiveReflectionSettings)}|${Math.fround(effectiveReflectionSettings.strength)}`
        : null;
      if (effectiveAmbientOcclusionChanged || effectiveReflectionColorKey !== state.reflectionColorKey) {
        state.temporal.histories.invalidateNames(["color"], "explicit");
        state.nativeTaa.invalidate();
      }
      const hzb = view.hierarchical_z_buffer;
      activeHzb = hzb;
      hzb.resetFrameStatistics();
      // Normal motion retains prediction. Explicit cuts invalidate history;
      // current-frame recovery, rather than VP epsilon, makes prediction safe.
      if (cameraCut || cameraChanged) hzb.invalidate("camera-cut");
      const identityHistory = state.temporal.histories.state("identity");
      const colorHistory = state.temporal.histories.state("color");
      const sunDirection = scene.physical_environment.snapshot().sunDirectionWorld;
      const sunAboveHorizon = sunDirection[1]! > -0.01;
      const vsmEnabled =
        !bootstrapShading && (hasLit || (fogEnabled && scene.volumetrics.heightFog.shadows)) &&
        world.physical !== null &&
        scene.physical_environment.solarEnabled &&
        sunAboveHorizon &&
        this._shadowVisibilityEnabled &&
        world.vsm !== null &&
        world.vsm.profile !== "shadow-disabled";
      const refinement = this._sceneRefinement.get(scene);
      if (!vsmEnabled && firstWorldView) {
        streaming?.releaseDemandContext(scene);
        if (!this._shadowVisibilityEnabled) {
          this._vsmAtlasRaster?.releaseForIdle(command);
        }
      }
      command.diagnostics?.expectVsm(vsmEnabled);
      const virtualTextures = materialPublication.usesVirtualTextures
        ? this._graphics.texture_residency.virtualTextures
        : null;
      if (virtualTextures && !batch.devicePrepared.has(virtualTextures)) {
        let vtFrameKey = "";
        for (let i = 0; i < batch.observations.length; i++) {
          const o = batch.observations[i]!;
          if (i > 0) {
            vtFrameKey += ";";
          }
          vtFrameKey += `${o.view.id},${o.scene.changeRevision},${o.state.width},${o.state.height},${this.deviceEpoch}`;
        }
        let vtStatic =
          batch.observations.length === 1 &&
          this._vtHasPrevVp &&
          vtFrameKey === this._vtPrevKey;
        const vtVp = batch.observations[0]?.state.camera.viewProjectionMatrix;
        if (vtStatic && vtVp) {
          for (let i = 0; i < 16; i++) {
            if (Math.abs((vtVp[i] ?? 0) - this._vtPrevVp[i]!) > 1e-6) {
              vtStatic = false;
              break;
            }
          }
        } else {
          vtStatic = false;
        }
        if (!vtStatic) {
          this._vtPrevKey = vtFrameKey;
          if (batch.observations.length === 1 && vtVp) {
            for (let i = 0; i < 16; i++) {
              this._vtPrevVp[i] = vtVp[i] ?? 0;
            }
            this._vtHasPrevVp = true;
          } else {
            this._vtHasPrevVp = false;
          }
        }
        const vtState = virtualTextures.state();
        const collectFeedback =
          !vtStatic ||
          frameIndex < 32 ||
          !vtState.complete ||
          vtState.pending > 0 ||
          (frameIndex & 3) === 0;
        virtualTextures.prepareFrame(command, frameIndex, vtFrameKey, collectFeedback);
        batch.devicePrepared.add(virtualTextures);
      }
      const family = batch.observations.filter((o) => o.scene === scene);
      if (refinement && streaming && firstWorldView) {
        let refKey = "";
        for (let i = 0; i < family.length; i++) {
          const o = family[i]!;
          const vp = o.state.camera.viewProjectionMatrix;
          refKey += `${o.view.id},${o.state.width},${o.state.height},${vp[0]},${vp[1]},${vp[2]},${vp[3]},${vp[4]},${vp[5]},${vp[6]},${vp[7]},${vp[8]},${vp[9]},${vp[10]},${vp[11]},${vp[12]},${vp[13]},${vp[14]},${vp[15]}|`;
        }
        const env = scene.physical_environment;
        const sunDir = env.sunDirectionWorld;
        const vs = this._vsmSettings;
        refKey += `${scene.changeRevision}|${scene.lights.version}|${env.source}|${env.opticalRevision}|${env.celestialRevision}|${env.solarEnabled ? 1 : 0}|${sunDir[0]},${sunDir[1]},${sunDir[2]}|${runtime.shadingPublication.revision}|${world.generation.currentProjectionEpoch}|${vs.filterMode},${vs.dirtyPageBudget},${vs.depthBiasTexels},${vs.angularBiasTexels},${vs.filterRadiusTexels},${vs.lightSize},${vs.clipExtentScale},${vs.clipSelectionBias},${vs.clipTransitionRatio},${vs.shadowLodErrorTexels},${vs.debugView}|${vsmEnabled ? 1 : 0}|${width}x${height}`;
        refinement.begin(
          refKey,
          `${this._graphics.texture_residency.publicationRevision}/${materialPublication.revision}`,
          frameIndex
        );
        if (publishedGeometryPages > 0) {
          refinement.noteGeometryPublication(frameIndex);
        }
        streaming.observeConvergence(refinement.evidence().phase !== "view-settled", scene);
      }
      const origin: [number, number, number] = [0, 0, 0];
      for (const axis of [0, 1, 2]) {
        const positions = family.map((o) => o.state.camera.worldMatrix[12 + axis]!);
        origin[axis] = (Math.min(...positions) + Math.max(...positions)) * 0.5;
      }
      const extent = Math.max(
        ...family.map(
          (o) =>
            o.state.camera.far +
            Math.hypot(
              o.state.camera.worldMatrix[12]! - origin[0],
              o.state.camera.worldMatrix[13]! - origin[1],
              o.state.camera.worldMatrix[14]! - origin[2]
            )
        )
      );
      if (!world.vsmInitialConverged && vsmEnabled && streaming) {
        const pub = streaming.evidence().publication;
        if (pub.shadowValid && pub.shadowStatus?.pendingPages === 0 && world.generation.currentGeneration > 0) {
          world.vsmInitialConverged = true;
        }
      }
      // During initial VSM fill (before first shadow convergence), boost dirtyPageBudget up to 32
      // (same 1-word VsmGeometryRaster shader bucket as 16 -> 0 shader recompile) so cold-start
      // shadow rasterization finishes 2x faster, then revert to the configured steady-state budget.
      const effectiveVsmSettings =
        !world.vsmInitialConverged && this._vsmSettings.dirtyPageBudget < 32
          ? { ...this._vsmSettings, dirtyPageBudget: 32 }
          : this._vsmSettings;
      const vsmSunDirection = world.generation.resolveSunDirection(
        sunDirection,
        this._vsmSettings.sunDirectionHysteresisRad
      );
      const activeCasterCount = vsmEnabled
        ? this._graphics.gpu_scene.domain(runtime.instanceHandle).physicalSlots.length
        : 0;
      const vsmPreview = vsmEnabled
        ? {
            ...buildVsmDirectionalFrameConstants(
              vsmSunDirection,
              origin,
              extent,
              world.vsm!,
              world.generation.currentGeneration,
              world.generation.currentProjectionEpoch,
              effectiveVsmSettings
            ),
            activeCasterCount,
            streamingActive: streaming !== null && streaming !== undefined
          }
        : null;
      const vsmSourceRevision = streaming?.contentRevision ?? 0;
      const bindings = this._graphics.render_world.bindings();
      const effectiveInstanceRevision = this._graphics.gpu_scene.effectiveContentRevision(command);
      const windSnapshot = scene.wind.snapshot();
      const hasWindMaterials = runtime.nativeMaterials?.hasWindAnimated === true;
      // The authored wind displacement is a source geometry fact, not a camera-distance LOD.
      // Legacy private uniform remains an all-distance active marker until the exact world WPO consumer is integrated.
      const wpoDisableDistance = 1e20;
      const windWpoActive =
        vsmEnabled &&
        hasWindMaterials &&
        isWindSnapshotActive(windSnapshot) &&
        windSnapshot.maxDisplacement > 0;
      let familyVsm = batch.vsm.get(scene);
      if (!familyVsm) {
        const wpoOriginUpdate = resolveVsmWpoOriginCpu(
          world.vsmWpoOrigin,
          origin,
          world.vsmWpoOrigin === null
        );
        const wpoOrigin = wpoOriginUpdate.origin;
        // Camera changes are not a change of physical world deformation.
        const wpoOriginKey = "world-wind";
        const windTicked =
          windWpoActive &&
          (world.lastVsmWindRevision < 0 || world.lastVsmWindRevision !== windSnapshot.revision);
        const vsmWpo: VsmFoliageWpoFrame = Object.freeze({
          enabled: windWpoActive,
          separateStaticDynamic: vsmEnabled && this._vsmSettings.separateStaticDynamicCache,
          origin: wpoOrigin,
          disableDistance: windWpoActive ? wpoDisableDistance : 0,
          fadeRatio: VSM_WPO_FADE_RATIO,
          maxDisplacement: windWpoActive ? windSnapshot.maxDisplacement : 0,
          windTicked,
          windGeneration: windSnapshot.revision
        });
        const generation = world.generation.prepare({
          deviceEpoch: this.deviceEpoch,
          partitionEpoch: world.vsm?.partitionEpoch ?? 0,
          scene: runtime.instanceHandle,
          sceneRevision: runtime.shadingPublication.revision,
          casterRevision: world.casterRevision,
          instanceRevision: effectiveInstanceRevision,
          coverageChanged: coverageChanged || materialPublication.viewDependentCoverage,
          sourceRevision: vsmSourceRevision,
          sunDirection: vsmSunDirection,
          sunDirectionHysteresisRad: this._vsmSettings.sunDirectionHysteresisRad,
          cameraCut: false,
          clipOriginExtent: vsmPreview?.clipOriginExtent ?? [],
          width: Math.max(...family.map((o) => o.state.width)),
          height: Math.max(...family.map((o) => o.state.height)),
          windWpoActive,
          windGeneration: windSnapshot.revision,
          windMaxDisplacement: windWpoActive ? windSnapshot.maxDisplacement : 0,
          wpoDisableDistance: windWpoActive ? wpoDisableDistance : 0,
          separateStaticDynamicCache: vsmEnabled && this._vsmSettings.separateStaticDynamicCache,
          wpoOriginKey: windWpoActive ? wpoOriginKey : "",
          impostorShadowActive: vsmEnabled && runtime.hasImpostors &&
            this._graphics.impostorAtlas.hasLayers && scene.impostorSwitchPixels > 0 &&
            !bootstrapShading && runtime.instanceCount > 0
        });
        const mutex = arbitrateVsmInvalidationMutex(
          batch.heavyEvent,
          vsmEnabled && generation.fullInvalidate && !generation.resized,
          // Structural shadow-route transitions cannot defer invalidation
          // while a new producer is admitted over old clean descriptors.
          world.vsmInitialConverged && !generation.impostorShadowRouteChanged
        );
        batch.heavyEvent = mutex.nextHeavyEvent;
        let effectiveGeneration = generation;
        if (mutex.deferInvalidation) {
          world.generation.abort();
          effectiveGeneration = {
            ...generation,
            fullInvalidate: false,
            rebuildDepth: false,
            rebuildDepthRange: false,
            invalidateMask: false,
            pageQuantumChanged: false,
            resized: false,
            wpoConfigChanged: false
          };
        } else {
          const pendingGeneration = generation;
          const pendingWpoOrigin = wpoOrigin;
          const pendingWindRevision = windSnapshot.revision;
          command.observeSubmission({
            submitted: () => {
              world.generation.commit(pendingGeneration);
              if (windWpoActive || world.vsmWpoOrigin !== null) {
                world.vsmWpoOrigin = pendingWpoOrigin;
                world.lastVsmWindRevision = pendingWindRevision;
              }
            },
            aborted: () => world.generation.abort(),
            failed: () => world.generation.invalidate()
          });
        }
        familyVsm = { generation: effectiveGeneration, projection: vsmPreview, wpo: vsmWpo };
        batch.vsm.set(scene, familyVsm);
      }
      const vsmWpo = familyVsm.wpo;
      const vsmGeneration = firstWorldView
        ? familyVsm.generation
        : {
            ...familyVsm.generation,
            fullInvalidate: false,
            rebuildDepth: false,
            rebuildDepthRange: false,
            invalidateMask: false,
            pageQuantumChanged: false,
            resized: false,
            wpoConfigChanged: false
          };
      if (
        streaming &&
        vsmEnabled &&
        firstWorldView &&
        (vsmGeneration.fullInvalidate || vsmGeneration.pageQuantumChanged)
      ) {
        streaming.beginShadowEpoch(scene, frameIndex);
      }
      command.diagnostics?.add(RendererMetric.VsmReasonMask, vsmGeneration.reasonMask);
      command.diagnostics?.add(RendererMetric.VsmFullInvalidation, Number(vsmGeneration.fullInvalidate));
      command.diagnostics?.add(RendererMetric.VsmRebuildDepth, Number(vsmGeneration.rebuildDepth));
      command.diagnostics?.add(RendererMetric.VsmSourceRevision, vsmSourceRevision);
      command.diagnostics?.add(RendererMetric.VsmCasterRevision, world.casterRevision);
      if (vsmEnabled && firstWorldView) {
        world.depthBounds!.prepareFrame(
          this._graphics.gpu_scene.domain(runtime.instanceHandle).physicalSlots,
          command,
          vsmGeneration,
          streaming ?? undefined
        );
      }
      // V2-W1: VSM fullInvalidate (e.g. moving sun) invalidates shadow pages only;
      // never wipe NativeTemporalSeed (which would also reset TAA, SSSR, and ReSTIR histories every frame).
      state.exposure.prepareFrame(timeDeltaSeconds, precipFlags.exposureHold, command);
      const seedCamera = view.gpu_camera_state;
      const hasImpostorsDynamic =
        runtime.hasImpostors &&
        this._graphics.impostorAtlas.hasLayers &&
        scene.impostorSwitchPixels > 0 &&
        !bootstrapShading;
      const hasGroundCoverDynamic =
        scene.groundCoverSurface !== null &&
        scene.groundCoverLayers.some((l) => l.enabled) &&
        !bootstrapShading;
      const hasWindDynamic = hasWindMaterials;
      const hasDynamicVelocity = hasImpostorsDynamic || hasGroundCoverDynamic || hasWindDynamic;
      state.seed.prepare(
        width,
        height,
        width === state.outputWidth && height === state.outputHeight ? "native" : "upscale",
        {
          view: camera.viewMatrix,
          projection: seedCamera.projectionMatrix,
          inverseView: seedCamera.view_matrix_inverse,
          inverseProjection: seedCamera.projection_matrix_inverse,
          jitter: frameJitter,
          // Seed has no radiometric history in Phase3. Physical P stays GPU-owned.
          preExposure: preExposure.multiplier
        },
        !identityHistory.readValid || cameraCut || cameraChanged,
        {
          instanceCapacity: bindings.scene.highWaterCount,
          hasDynamicVelocity
        }
      );
      const hasOit =
        !bootstrapShading && (runtime.nativeMaterials?.hasOit ?? false) && runtime.oitInstanceCount > 0;
      const hasSeparateTranslucency =
        !bootstrapShading &&
        (runtime.nativeMaterials?.hasSeparateTranslucency ?? false) &&
        runtime.separateTranslucencyCount > 0;
      const sceneHasRefractive =
        !bootstrapShading &&
        (runtime.nativeMaterials?.hasRefractiveTransmission ?? false) &&
        runtime.refractiveInstanceCount > 0;
      const viewVisibility = (() => {
        const vp = view.gpu_camera_state.viewProjectionMatrix;
        const camX = camera.worldMatrix[12]!;
        const camY = camera.worldMatrix[13]!;
        const camZ = camera.worldMatrix[14]!;
        const hasVp = vp != null && vp.length >= 16;
        const r0x = hasVp ? vp[0]! : 0, r0y = hasVp ? vp[4]! : 0, r0z = hasVp ? vp[8]! : 0, r0w = hasVp ? vp[12]! : 0;
        const r1x = hasVp ? vp[1]! : 0, r1y = hasVp ? vp[5]! : 0, r1z = hasVp ? vp[9]! : 0, r1w = hasVp ? vp[13]! : 0;
        const r2x = hasVp ? vp[2]! : 0, r2y = hasVp ? vp[6]! : 0, r2z = hasVp ? vp[10]! : 0, r2w = hasVp ? vp[14]! : 0;
        const r3x = hasVp ? vp[3]! : 0, r3y = hasVp ? vp[7]! : 0, r3z = hasVp ? vp[11]! : 0, r3w = hasVp ? vp[15]! : 0;
        const planes = [
          [r3x + r0x, r3y + r0y, r3z + r0z, r3w + r0w],
          [r3x - r0x, r3y - r0y, r3z - r0z, r3w - r0w],
          [r3x + r1x, r3y + r1y, r3z + r1z, r3w + r1w],
          [r3x - r1x, r3y - r1y, r3z - r1z, r3w - r1w],
          [r2x, r2y, r2z, r2w],
          [r3x - r2x, r3y - r2y, r3z - r2z, r3w - r2w]
        ] as const;
        const boxInFrustum = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean => {
          if (!hasVp) return true;
          for (let i = 0; i < 6; i++) {
            const p = planes[i]!;
            const a = p[0]!, b = p[1]!, c = p[2]!, d = p[3]!;
            if (a * (a >= 0 ? x1 : x0) + b * (b >= 0 ? y1 : y0) + c * (c >= 0 ? z1 : z0) + d < 0) {
              return false;
            }
          }
          return true;
        };
        const pe = scene.physical_environment;
        const sunDir = pe.sunDirectionWorld;
        const sx = sunDir[0]!, sy = sunDir[1]!, sz = sunDir[2]!;
        const sunActive = world.physical !== null && pe.solarEnabled && sy > -0.15;
        // Exact Minkowski frustum-plane sun-cone test: true iff exists P in view frustum and t in [0, tMax]
        // such that P + t * sunDir intersects [x0..x1, y0..y1, z0..z1].
        const boxInSunCone = (
          x0: number, y0: number, z0: number,
          x1: number, y1: number, z1: number,
          tMax: number
        ): boolean => {
          if (!hasVp) return true;
          if (!sunActive) return boxInFrustum(x0, y0, z0, x1, y1, z1);
          // Test the 5 finite frustum planes (left, right, bottom, top, near; Reverse-Z plane 5 is also near/far safe).
          for (let i = 0; i < 6; i++) {
            const p = planes[i]!;
            const a = p[0]!, b = p[1]!, c = p[2]!, d = p[3]!;
            const maxOnBox = a * (a >= 0 ? x1 : x0) + b * (b >= 0 ? y1 : y0) + c * (c >= 0 ? z1 : z0) + d;
            const sunDot = a * sx + b * sy + c * sz;
            const coneGain = sunDot < 0 ? -tMax * sunDot : 0;
            if (maxOnBox + coneGain < 0) {
              return false;
            }
          }
          return true;
        };

        let sceneMinY = Infinity;
        for (const mesh of scene.instances.instances) {
          const bb = mesh.bounding_box;
          if (bb.length >= 6 && Number.isFinite(bb[1]!) && bb[1]! <= bb[4]! && bb[1]! < sceneMinY) {
            sceneMinY = bb[1]!;
          }
        }
        const groundY = Number.isFinite(sceneMinY) ? sceneMinY : 0;

        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        let foundTransCaster = false;
        let allTransMinX = Infinity, allTransMinY = Infinity, allTransMinZ = Infinity;
        let allTransMaxX = -Infinity, allTransMaxY = -Infinity, allTransMaxZ = -Infinity;
        let foundAnyTransCaster = false;
        let maxVisDistSq = 0;
        let visMinX = Infinity, visMinY = Infinity, visMinZ = Infinity;
        let visMaxX = -Infinity, visMaxY = -Infinity, visMaxZ = -Infinity;
        let hasVisibleRefractiveSurface = false;
        let visibleRefractiveTileBudget = 0;
        const tilesW = Math.max(1, Math.ceil(width / 8));
        const tilesH = Math.max(1, Math.ceil(height / 8));
        const fullTiles = tilesW * tilesH;
        const refrTileMaskWords = Math.ceil(fullTiles / 32);
        const refrCoveredTileBits =
          sceneHasRefractive && refrTileMaskWords > 0 && refrTileMaskWords <= 4096
            ? new Uint32Array(refrTileMaskWords)
            : null;
        let rCastMinX = Infinity, rCastMinY = Infinity, rCastMinZ = Infinity;
        let rCastMaxX = -Infinity, rCastMaxY = -Infinity, rCastMaxZ = -Infinity;
        let foundRefractiveBounds = false;
        const straightTintBoxes: Array<{
          readonly min: readonly [number, number, number];
          readonly max: readonly [number, number, number];
        }> = [];
        const sunTintBoxes: Array<{
          readonly min: readonly [number, number, number];
          readonly max: readonly [number, number, number];
        }> = [];
        const opaqueShadowBoxes: Array<readonly [number, number, number, number, number, number]> = [];
        const visRefrScreenBoxes: Array<{ u0: number; u1: number; v0: number; v1: number; convex: boolean }> = [];
        let multiSlabColsMask = 0;
        const markColsRange = (uLo: number, uHi: number): void => {
          const c0 = Math.max(0, Math.min(31, Math.floor(Math.max(0, uLo) * 32)));
          const c1 = Math.max(0, Math.min(31, Math.floor(Math.min(0.999999, uHi) * 32)));
          for (let c = c0; c <= c1; c++) {
            multiSlabColsMask = (multiSlabColsMask | (1 << c)) >>> 0;
          }
        };
        const refractiveItems: Array<{
          readonly min: readonly [number, number, number];
          readonly max: readonly [number, number, number];
          readonly distSq: number;
          readonly convex: boolean;
        }> = [];
        const disableCausticDemandCulling = captureSceneFieldCandidate() || !captureAmortizationOff("revert.transport-caustic-demand-truncate") || captureAmortizationOff("transport.disable-caustic-demand-culling");
        let preCulledCausticCasterCount = 0;
        const preCulledCausticCasterBoxes: Array<{
          readonly min: readonly [number, number, number];
          readonly max: readonly [number, number, number];
        }> = [];

        const secondaryMediumBounds=currentSecondaryMediumBounds(runtime,this._graphics.gpu_scene);
        for (const mesh of scene.instances.instances) {
          const bb = mesh.bounding_box;
          const bbValid =
            bb.length >= 6 &&
            Number.isFinite(bb[0]!) &&
            Number.isFinite(bb[3]!) &&
            bb[0]! <= bb[3]! &&
            bb[1]! <= bb[4]! &&
            bb[2]! <= bb[5]!;
          if (!bbValid) continue;
          const x0 = bb[0]!, y0 = bb[1]!, z0 = bb[2]!, x1 = bb[3]!, y1 = bb[4]!, z1 = bb[5]!;
          const inFrustum = boxInFrustum(x0, y0, z0, x1, y1, z1);
          if (inFrustum) {
            if (x0 < visMinX) visMinX = x0;
            if (y0 < visMinY) visMinY = y0;
            if (z0 < visMinZ) visMinZ = z0;
            if (x1 > visMaxX) visMaxX = x1;
            if (y1 > visMaxY) visMaxY = y1;
            if (z1 > visMaxZ) visMaxZ = z1;
            const fx = Math.max(Math.abs(x0 - camX), Math.abs(x1 - camX));
            const fy = Math.max(Math.abs(y0 - camY), Math.abs(y1 - camY));
            const fz = Math.max(Math.abs(z0 - camZ), Math.abs(z1 - camZ));
            const d2 = fx * fx + fy * fy + fz * fz;
            if (d2 > maxVisDistSq) {
              maxVisDistSq = d2;
            }
          }
          const mat = mesh.material as
            | {
                transparent?: boolean;
                transmission_factor?: number;
                thickness_factor?: number;
                roughness_factor?: number;
                roughness?: number;
                diffuse_color?: { readonly a?: number };
              }
            | undefined;
          const isRefractive = Boolean(mat && Number(mat.transmission_factor) > 0);
          const isOpaqueShadow = Boolean(mesh.castShadow && mat && !mat.transparent && !isRefractive);
          if (sceneHasRefractive && isOpaqueShadow) {
            opaqueShadowBoxes.push([x0, y0, z0, x1, y1, z1]);
          }
          if (sceneHasRefractive && isRefractive && inFrustum) {
            hasVisibleRefractiveSurface = true;
            const meshConvex = mesh.geometry?.isConvexSolid() === true;
            if (!hasVp) {
              visibleRefractiveTileBudget = fullTiles;
              multiSlabColsMask = 0xffffffff;
            } else {
              let sxMin = 1;
              let sxMax = -1;
              let syMin = 1;
              let syMax = -1;
              let crossesNear = false;
              for (let cx = 0; cx < 2; cx++) {
                const px = cx === 0 ? x0 : x1;
                for (let cy = 0; cy < 2; cy++) {
                  const py = cy === 0 ? y0 : y1;
                  for (let cz = 0; cz < 2; cz++) {
                    const pz = cz === 0 ? z0 : z1;
                    const cw = vp[3]! * px + vp[7]! * py + vp[11]! * pz + vp[15]!;
                    if (cw <= 0.05) {
                      crossesNear = true;
                      break;
                    }
                    const invW = 1.0 / cw;
                    const nx = (vp[0]! * px + vp[4]! * py + vp[8]! * pz + vp[12]!) * invW;
                    const ny = (vp[1]! * px + vp[5]! * py + vp[9]! * pz + vp[13]!) * invW;
                    if (nx < sxMin) sxMin = nx;
                    if (nx > sxMax) sxMax = nx;
                    if (ny < syMin) syMin = ny;
                    if (ny > syMax) syMax = ny;
                  }
                  if (crossesNear) break;
                }
                if (crossesNear) break;
              }
              if (crossesNear || sxMin > sxMax) {
                visibleRefractiveTileBudget = fullTiles;
                multiSlabColsMask = 0xffffffff;
              } else {
                const u0 = Math.max(0, Math.min(1, sxMin * 0.5 + 0.5));
                const u1 = Math.max(0, Math.min(1, sxMax * 0.5 + 0.5));
                const v0 = Math.max(0, Math.min(1, 0.5 - syMax * 0.5));
                const v1 = Math.max(0, Math.min(1, 0.5 - syMin * 0.5));
                if (visibleRefractiveTileBudget < fullTiles) {
                  if (refrCoveredTileBits !== null) {
                    const tx0 = Math.max(0, Math.floor(u0 * tilesW) - 1);
                    const tx1 = Math.min(tilesW - 1, Math.ceil(u1 * tilesW) + 1);
                    const ty0 = Math.max(0, Math.floor(v0 * tilesH) - 1);
                    const ty1 = Math.min(tilesH - 1, Math.ceil(v1 * tilesH) + 1);
                    for (let ty = ty0; ty <= ty1; ty++) {
                      const rowBase = ty * tilesW;
                      for (let tx = tx0; tx <= tx1; tx++) {
                        const idx = rowBase + tx;
                        const wIdx = idx >>> 5;
                        const bit = (1 << (idx & 31)) >>> 0;
                        if ((refrCoveredTileBits[wIdx]! & bit) === 0) {
                          refrCoveredTileBits[wIdx] = (refrCoveredTileBits[wIdx]! | bit) >>> 0;
                          visibleRefractiveTileBudget++;
                        }
                      }
                    }
                  } else {
                    const tw = Math.min(tilesW, Math.ceil((u1 - u0) * tilesW) + 2);
                    const th = Math.min(tilesH, Math.ceil((v1 - v0) * tilesH) + 2);
                    visibleRefractiveTileBudget = Math.min(
                      fullTiles,
                      visibleRefractiveTileBudget + Math.max(0, tw * th)
                    );
                  }
                }
                if (!meshConvex) {
                  markColsRange(u0 - 0.03, u1 + 0.03);
                }
                visRefrScreenBoxes.push({ u0, u1, v0, v1, convex: meshConvex });
              }
            }
          }
          if (!mesh.castShadow || !mat || (!mat.transparent && !isRefractive)) {
            continue;
          }
          const matThick = Number(mat.thickness_factor ?? 0);
          const matRough = Number(mat.roughness_factor ?? mat.roughness ?? 0);
          // All shadow-casting transparent/refractive instances are excluded from VSM/LocalVSM depth raster
          // and MUST be included in transparentCasterBounds & localLightsOverlapTransparentCasters so
          // SunShadowPass & MegaLightsV2 CWBVH-8 evaluate both tinted sheet/slab transmission and smooth
          // solid-glass direct-light umbra occlusion (roughPass == 0) around RefractiveCausticsPass focal spots.
          const dropH = Math.max(0.5, y1 - groundY);
          const sunTMax = Math.min(64.0, dropH / Math.max(sy, 0.08) + 2.0);
          straightTintBoxes.push({
            min: [x0, y0, z0] as const,
            max: [x1, y1, z1] as const
          });
          foundAnyTransCaster = true;
          if (boxInSunCone(x0, y0, z0, x1, y1, z1, sunTMax)) {
            if (x0 < minX) minX = x0;
            if (y0 < minY) minY = y0;
            if (z0 < minZ) minZ = z0;
            if (x1 > maxX) maxX = x1;
            if (y1 > maxY) maxY = y1;
            if (z1 > maxZ) maxZ = z1;
            sunTintBoxes.push({
              min: [x0, y0, z0] as const,
              max: [x1, y1, z1] as const
            });
            foundTransCaster = true;
          }

          if (sceneHasRefractive && isRefractive) {
            const causticPad = Math.min(5.0, dropH * 1.15 + 0.5);
            const nearCamSq =
              (0.5 * (x0 + x1) - camX) ** 2 +
              (0.5 * (y0 + y1) - camY) ** 2 +
              (0.5 * (z0 + z1) - camZ) ** 2;
            const matTrans = Number(mat.transmission_factor ?? 0);
            const eligibleSmoothCausticCaster =
              captureSceneFieldCandidate()?matTrans>0:matTrans >= 0.95 && matThick > 1e-5 && matRough < 0.22;
            const inCausticCone =
              inFrustum ||
              boxInSunCone(
                x0 - causticPad,
                y0,
                z0 - causticPad,
                x1 + causticPad,
                y1,
                z1 + causticPad,
                sunTMax
              );
            if (disableCausticDemandCulling || (inCausticCone && nearCamSq <= 28 * 28)) {
              if (x0 < rCastMinX) rCastMinX = x0;
              if (y0 < rCastMinY) rCastMinY = y0;
              if (z0 < rCastMinZ) rCastMinZ = z0;
              if (x1 > rCastMaxX) rCastMaxX = x1;
              if (y1 > rCastMaxY) rCastMaxY = y1;
              if (z1 > rCastMaxZ) rCastMaxZ = z1;
              foundRefractiveBounds = true;
              if (eligibleSmoothCausticCaster) {
                refractiveItems.push({
                  min: [x0, y0, z0] as const,
                  max: [x1, y1, z1] as const,
                  distSq: nearCamSq,
                  convex: mesh.geometry?.isConvexSolid() === true
                });
              }
            } else if (eligibleSmoothCausticCaster) {
              preCulledCausticCasterCount++;
              preCulledCausticCasterBoxes.push({
                min: [x0, y0, z0] as const,
                max: [x1, y1, z1] as const
              });
            }
          }
        }

        let localLightsOverlapTransparentCasters = false;
        if (foundAnyTransCaster && straightTintBoxes.length > 0) {
          const hasVis = visMinX <= visMaxX;
          for (const light of scene.lights.elements) {
            if (!light.casts_shadow || !(light.intensity > 0)) {
              continue;
            }
            if ((light as { isDirectionalLight?: boolean }).isDirectionalLight === true) {
              continue;
            }
            const wm = light.worldMatrix;
            const lx = wm[12]!;
            const ly = wm[13]!;
            const lz = wm[14]!;
            const rawRange = Number((light as { distance?: number }).distance ?? 0);
            const effRange =
              rawRange > 0 && rawRange < 1e9
                ? rawRange
                : Math.min(36.0, Math.max(6.0, Math.sqrt(Math.max(Number(light.intensity), 0) / 0.015)));
            const lPad =
              Math.max(
                Number((light as { width?: number }).width ?? 0),
                Number((light as { height?: number }).height ?? 0),
                Number((light as { radius?: number }).radius ?? 0)
              ) *
                0.6 +
              0.5;
            const reachSq = (effRange + 2.0) * (effRange + 2.0);
            for (const tb of straightTintBoxes) {
              if (hasVis) {
                const segMinX = Math.min(visMinX, lx - lPad);
                const segMaxX = Math.max(visMaxX, lx + lPad);
                const segMinY = Math.min(visMinY, ly - lPad);
                const segMaxY = Math.max(visMaxY, ly + lPad);
                const segMinZ = Math.min(visMinZ, lz - lPad);
                const segMaxZ = Math.max(visMaxZ, lz + lPad);
                if (
                  segMaxX < tb.min[0] ||
                  segMinX > tb.max[0] ||
                  segMaxY < tb.min[1] ||
                  segMinY > tb.max[1] ||
                  segMaxZ < tb.min[2] ||
                  segMinZ > tb.max[2]
                ) {
                  continue;
                }
              }
              const cx = Math.max(tb.min[0], Math.min(lx, tb.max[0]));
              const cy = Math.max(tb.min[1], Math.min(ly, tb.max[1]));
              const cz = Math.max(tb.min[2], Math.min(lz, tb.max[2]));
              const dx = lx - cx;
              const dy = ly - cy;
              const dz = lz - cz;
              if (dx * dx + dy * dy + dz * dz <= reachSq) {
                localLightsOverlapTransparentCasters = true;
                if (tb.min[0] < allTransMinX) allTransMinX = tb.min[0];
                if (tb.min[1] < allTransMinY) allTransMinY = tb.min[1];
                if (tb.min[2] < allTransMinZ) allTransMinZ = tb.min[2];
                if (tb.max[0] > allTransMaxX) allTransMaxX = tb.max[0];
                if (tb.max[1] > allTransMaxY) allTransMaxY = tb.max[1];
                if (tb.max[2] > allTransMaxZ) allTransMaxZ = tb.max[2];
              }
            }
          }
        }
        if (!foundTransCaster && localLightsOverlapTransparentCasters && allTransMinX <= allTransMaxX) {
          minX = allTransMinX; minY = allTransMinY; minZ = allTransMinZ;
          maxX = allTransMaxX; maxY = allTransMaxY; maxZ = allTransMaxZ;
          foundTransCaster = true;
        }
        if (multiSlabColsMask !== 0xffffffff && visRefrScreenBoxes.length > 1) {
          // Pairwise screen-space overlap for thin parallel panes (straight rays can only intersect another glass
          // pane overlapping in screen X and Y); thick/curved solids separately allow multi-slab across all columns
          // via hasMultipleRefractives (dims_flags.z bit 10) to preserve lateral prism TIR into neighbors.
          for (let i = 0; i < visRefrScreenBoxes.length; i++) {
            const a = visRefrScreenBoxes[i]!;
            for (let j = i + 1; j < visRefrScreenBoxes.length; j++) {
              const b = visRefrScreenBoxes[j]!;
              const ox0 = Math.max(a.u0, b.u0);
              const ox1 = Math.min(a.u1, b.u1);
              const oy0 = Math.max(a.v0, b.v0);
              const oy1 = Math.min(a.v1, b.v1);
              if (ox0 <= ox1 + 0.02 && oy0 <= oy1 + 0.02) {
                markColsRange(ox0 - 0.02, ox1 + 0.02);
              }
            }
          }
        }
        refractiveItems.sort((a, b) => a.distSq - b.distSq);
        const isCasterSunClear = (cMin: readonly [number, number, number], cMax: readonly [number, number, number]): boolean => {
          if (!sunActive || sy <= 0.05) return false;
          const tReach = 18.0;
          const eMinX = Math.min(cMin[0], cMin[0] + sx * tReach) - 0.02;
          const eMaxX = Math.max(cMax[0], cMax[0] + sx * tReach) + 0.02;
          const eMinY = cMin[1] + 0.02;
          const eMaxY = cMax[1] + sy * tReach + 0.02;
          const eMinZ = Math.min(cMin[2], cMin[2] + sz * tReach) - 0.02;
          const eMaxZ = Math.max(cMax[2], cMax[2] + sz * tReach) + 0.02;
          for (let bi = 0; bi < opaqueShadowBoxes.length; bi++) {
            const ob = opaqueShadowBoxes[bi]!;
            if (ob[4] <= cMin[1] + 0.02) continue;
            if (
              ob[3] >= eMinX && ob[0] <= eMaxX &&
              ob[4] >= eMinY && ob[1] <= eMaxY &&
              ob[5] >= eMinZ && ob[2] <= eMaxZ
            ) {
              return false;
            }
          }
          return true;
        };
        return {
          secondaryMediumBounds,
          hasVisibleRefractiveSurface,
          maxVisibleRefractiveTilesHint: hasVisibleRefractiveSurface ? Math.max(64, visibleRefractiveTileBudget) : 0,
          multiSlabRefractiveColsMask: multiSlabColsMask >>> 0,
          hasMultipleRefractives: visRefrScreenBoxes.length > 1,
          refractiveCasterBounds: foundRefractiveBounds
            ? { min: [rCastMinX, rCastMinY, rCastMinZ] as const, max: [rCastMaxX, rCastMaxY, rCastMaxZ] as const }
            : null,
          refractiveCasters: captureSceneFieldCandidate()?secondaryMediumBounds.boxes.map((box,index)=>{
            // Same frozen source row/geometry tuple as exact secondary medium
            // boundary handling. One nominated physical first caster per job;
            // never merge unrelated identity envelopes into ownership.
            const source=secondaryMediumBounds.solidSources?.find(s=>s.boxIndex===index);
            return {min:box.min,max:box.max,singleConvex:false,sunUnoccluded:false,opaqueBlockers:opaqueShadowBoxes,
              sourceIdentity:source?[source.ordinal,source.material,source.product,source.generation] as const:undefined,causticCastsShadow:source?.castsShadow};
          }).filter(c=>c.causticCastsShadow!==false):refractiveItems.map(({ min, max, convex }) => ({
            min,
            max,
            singleConvex: convex,
            sunUnoccluded: !disableCausticDemandCulling&&isCasterSunClear(min, max),
            opaqueBlockers: opaqueShadowBoxes
          })),
          preCulledCausticCasterCount,
          unsupportedWorldCausticCasterCount:Math.max(0,(secondaryMediumBounds.source?.solid??0)-secondaryMediumBounds.boxes.length),
          preCulledCausticCasterBoxes,
          transparentCasterBounds: foundTransCaster
            ? {
                min: [minX, minY, minZ] as const,
                max: [maxX, maxY, maxZ] as const,
                sceneMinY: groundY,
                boxes: sunTintBoxes.length > 0 ? sunTintBoxes : straightTintBoxes
              }
            : null,
          localLightsOverlapTransparentCasters,
          maxVisibleReceiverDistM: maxVisDistSq > 0 ? Math.sqrt(maxVisDistSq) : Infinity
        };
      })();
      const hasRefractiveTransmission =
        sceneHasRefractive && viewVisibility.hasVisibleRefractiveSurface;
      const hasRefractiveCaustics =
        sceneHasRefractive && viewVisibility.refractiveCasters.length > 0;
      const hasTransparency = hasOit || hasSeparateTranslucency || hasRefractiveTransmission || hasRefractiveCaustics;
      if (!hasSeparateTranslucency) {
        state.transparency.releaseSeparateHistory(command.gpuDone);
      }
      const hasClouds = cloudsEnabled;
      const inlineTemporalClassify = frameUsesInlineTemporalClassification({
        internalWidth: width,
        internalHeight: height,
        outputWidth: state.outputWidth,
        outputHeight: state.outputHeight,
        fsr3Enabled: temporalPolicy !== "bypass",
        hasTransparency,
        hasOit,
        hasSeparateTranslucency,
        hasRefractiveTransmission,
        hasRefractiveCaustics,
        clouds: hasClouds,
        debugView: this._render_debug_view
      });
      if (temporalPolicy !== "bypass") {
        state.temporal.histories.alignReadIndex("color", state.seed.frame.historyReadIndex);
      }
      state.seed.attach(
        command,
        temporalPolicy === "bypass"
          ? "surface-writer"
          : inlineTemporalClassify
            ? "inline-taa"
            : "classification"
      );
      if (temporalPolicy !== "bypass") {
        state.nativeTaa.prepareFrame(command, {
          width,
          height,
          outputWidth: state.outputWidth,
          outputHeight: state.outputHeight,
          jitter: frameJitter,
          reset: !colorHistory.readValid || !state.seed.frame.previousValid,
          inlineClassify: inlineTemporalClassify,
          hasTransparentReceiver: hasOit,
          hasTransparencyMask: hasOit || hasClouds,
          hasPreviousDepth: state.targets.hasDepthHistory,
          hasReflectionVirtualMotion:
            hasRefractiveTransmission ||
            (reflectionEnabled &&
              state.reflection !== null &&
              isSssrProfile(reflectionProfile) &&
              !bootstrapShading &&
              runtime.nativeMaterials!.hasOpaqueLit),
          unjitteredViewProj: view.gpu_camera_state.viewProjectionMatrix,
          inverseViewProj: view.gpu_camera_state.view_projection_matrix_inverse,
          historyReadIndex: state.seed.frame.historyReadIndex
        });
      }
      hzb.beginFrame(sampleIndex, {
        renderScale: Math.round(state.renderScale * 1_000_000),
        feature:
          Number(this.packed_visibility_hzb_enabled) |
          (Number(this.packed_visibility_current_hzb_late_recheck_enabled) << 1)
      });
      const prepareJob = {
        shadowFrame: vsmPreview,
        shadowWpo: vsmWpo,
        runtime,
        assets: bindings.assets,
        scene: bindings.scene,
        countersEnabled: sampleGeometryCounters,
        width,
        height,
        lodViewportWidth: state.outputWidth,
        // M6 §2.3: anchor geometry LOD SSE to outputHeight so renderScale < 1.0 (e.g. 0.67x)
        // never prematurely downgrades meshlet LOD relative to the 1.0x display target.
        hierarchyView: createPackedHierarchyView(camera, state.outputHeight),
        worldToClipMatrix: camera.viewProjectionMatrix,
        virtualGeometry: runtime.virtualGeometry ?? undefined,
        sseThreshold: this.geometrySseThreshold(descriptor),
        peripherySseBoost: this.packed_visibility_periphery_sse_boost,
        frameGeometryBudget:
          this._initializationConfig?.frameGeometry?.maxBytes === undefined
            ? undefined
            : { maxBytes: this._initializationConfig.frameGeometry.maxBytes },
        previousHzb:
          this.packed_visibility_hzb_enabled &&
          runtime.virtualGeometry !== null &&
          this.packed_visibility_current_hzb_late_recheck_enabled
            ? packedPreviousHzb(hzb, view.gpu_previous_camera_state.viewProjectionMatrix)
            : null,
        demandFrameRevisionLow: frameIndex >>> 0,
        demandContext: descriptor,
        streamingRuntime: streaming ?? undefined,
        demandFrameIndex: frameIndex,
        coverageTemporal: temporalPolicy !== "bypass" && this.temporal_jitter_enabled,
        coverageFrameIndex: state.nativeTaa.preparedFrameIndex,
        currentHzbLateRecheck:
          this.packed_visibility_current_hzb_late_recheck_enabled && runtime.virtualGeometry !== null
            ? {
                width: hzb.width,
                height: hzb.height,
                mipLevelCount: hzb.mipLevelCount
              }
            : null,
        windMaxDisplacement: hasWindMaterials && isWindSnapshotActive(windSnapshot) ? windSnapshot.maxDisplacement : 0,
        windOwner:view.globalWind,
        effectiveGeometryRevision:effectiveInstanceRevision,
        geometryCoverageRevision:materialPublication.revision,
        staticHzbEligible:!hasImpostorsDynamic&&!hasGroundCoverDynamic&&(!hasWindMaterials||!isWindSnapshotActive(windSnapshot))&&!coverageChanged&&!materialPublication.viewDependentCoverage&&publishedGeometryPages===0,
        temporalRevs: {
          buffer: state.seed.frame.instanceRevs,
          currBase: state.seed.frame.currRevBase,
          capacity: state.seed.frame.revCapacity
        },
        hasDynamicVelocity,
        minInstancePixels: !bootstrapShading ? scene.minInstancePixels : 0,
        impostorSwitchPixels:
          runtime.hasImpostors && this._graphics.impostorAtlas.hasLayers && !bootstrapShading
            ? scene.impostorSwitchPixels
            : 0,
        impostorHysteresis: scene.impostorHysteresis,
        impostorPass:
          runtime.hasImpostors && this._graphics.impostorAtlas.hasLayers && scene.impostorSwitchPixels > 0 && !bootstrapShading
            ? this._impostorPass
            : undefined
      };
      const job: PackedVisibilityJob = {
        ...prepareJob,
        prepared: this._visibilityFeature.prepare(
          prepareJob,
          sampleGeometryCounters ? this._instrumentation.counterBuffer! : runtime.counterSink,
          view.gpu_camera_state.buffer,
          command
        )
      };
      let finalPixelLighting:
        import("../lighting/FinalPixelLightingPublication.js").FinalPixelLightingFrame | null = null;
      const localContactTuples: readonly [number, number, number, number] = [
        FINAL_PIXEL_CONTACT_SHADOW_UNUSED,
        FINAL_PIXEL_CONTACT_SHADOW_UNUSED,
        FINAL_PIXEL_CONTACT_SHADOW_UNUSED,
        FINAL_PIXEL_CONTACT_SHADOW_UNUSED
      ];
      if (!bootstrapShading && (hasLit || scene.volumetrics.enabled)) {
        const publication = localLightPublication(environment.lights);
        // Use direct linear list (mode = 1, 0 GPU cluster dispatches!) for <= 2 lights, unshadowed
        // <= 16 direct lights, or MegaLightsV2 <= 128 lights (StochRayGen already reads linear list
        // directly for n <= 128, eliminating 0.57 ms dead 3D cluster binning on 64-light halls!).
        const lightCount = publication.ids.length;
        const megaLightsUsesLinear =
          !captureAmortizationOff("revert.m2-megalights-roofline") &&
          !scene.volumetrics.enabled &&
          lightCount <= 128 &&
          (lightCount > 16 || environment.lights.hasShadowedRectAreaLights);
        const modeADirect = lightCount <= 16 && !scene.volumetrics.enabled;
        const localLightMode: 0 | 1 | 2 =
          lightCount === 0 ? 0 : lightCount <= 2 || modeADirect || megaLightsUsesLinear ? 1 : 2;
        const lookupCount =
          localLightMode === 2 ? Math.ceil(width / 32) * Math.ceil(height / 32) * 24 : 1;
        const descriptorCount = vsmEnabled
          ? vsmSamplingDescriptorCount(
              world.vsm!.capabilities.virtualPagesPerAxis,
              world.vsm!.capabilities.clipLevels
            )
          : 1;
        const localShadowSegment =
          localVsmPlan?.active && world.vsm?.atlasDepth
            ? {
                lightCount: localVsmPlan.lightCount,
                faceCount: localVsmPlan.faceCount,
                atlasDimension: world.vsm.capabilities.atlasDimension,
                slotStride: LOCAL_VSM_SLOT_STRIDE,
                border: LOCAL_VSM_BORDER,
                temporalPhase: temporalPolicy !== "bypass" ? frameIndex % VSM_FILTER_NOISE_PHASES : 0,
                flags:
                  (Number(captureAmortizationOff("revert.direct-local-vsm-normal-bias")) << 0) |
                  (Number(captureAmortizationOff("revert.direct-local-pcss-umbra")) << 1) |
                  (Number(captureAmortizationOff("revert.local-vsm-dynamic-f2")) << 2) |
                  (Number(captureAmortizationOff("revert.local-vsm-terminator-f4")) << 3) |
                  (Number(captureAmortizationOff("revert.m2-local-vsm-seam")) << 4) |
                  (Number(captureAmortizationOff("revert.m2f-local-vsm-dilation")) << 5) |
                  (Number(captureAmortizationOff("revert.m2f-local-vsm-pcss-quality")) << 6)
              }
            : undefined;
        finalPixelLighting = state.lighting.prepare(
          lookupCount,
          descriptorCount,
          command,
          undefined,
          localShadowSegment,
          localContactTuples
        );
        localLightWork = state.localLights.prepare({
          publication,
          lookupTarget: {
            buffer: finalPixelLighting.buffer,
            offset: finalPixelLighting.plan.lookupOffset,
            size: finalPixelLighting.plan.lookupBytes
          },
          view: {
            width,
            height,
            near: camera.near,
            far: camera.far,
            depthConversion: camera.isInfiniteFar
              ? [0, camera.near]
              : [
                  camera.near / (camera.far - camera.near),
                  (camera.far * camera.near) / (camera.far - camera.near)
                ],
            projection: [
              view.gpu_camera_state.projectionMatrix[0]!,
              view.gpu_camera_state.projectionMatrix[5]!,
              -view.gpu_camera_state.projectionMatrix[8]!,
              -view.gpu_camera_state.projectionMatrix[9]!
            ],
            view: camera.viewMatrix
          },
          frameIndex,
          deviceEpoch: this.deviceEpoch,
          mode: localLightMode,
          media: scene.volumetrics.enabled
        });
      }
      const weatherSnap = scene.weather.snapshot();
      const envSnap = viewEnvSnap;
      if (firstWorldView && weatherSnap.enabled) {
        const metersPerWorld = Math.max(1e-4, envSnap.worldToUnit * 1000.0);
        const wm = camera.worldMatrix;
        const vm = camera.viewMatrix;
        // View space looks along -Z, so row 2 negated (-vm[2], -vm[6], -vm[10]) is the exact camera forward vector.
        scene.weather.setCameraContext(
          [wm[12]! * metersPerWorld, wm[13]! * metersPerWorld, wm[14]! * metersPerWorld],
          [-vm[2]!, -vm[6]!, -vm[10]!]
        );
      }
      const fogFrame = fogEnabled
        ? state.fog.stage(
            command,
            scene,
            camera,
            localLightWork,
            batch.mediaSnapshots.get(scene)!,
            {
              viewProjection: view.gpu_camera_state.viewProjectionMatrix,
              inverseViewProjection: view.gpu_camera_state.view_projection_matrix_inverse,
              frameIndex,
              lightningFlash: weatherSnap.enabled ? weatherSnap.lightning.fogFlashRgb : undefined,
              directionalIncident:world.physical!==null&&froxelFogActive&&(reflectionEnabled||hasRefractiveTransmission),
              directionalIncidentBudgetBytes:this._graphics.vram_governor.budgetBytes===null?Infinity:
                Math.max(0,this._graphics.vram_governor.budgetBytes-this._graphics.resource_accounting.totalBytes),
              resetHistory: cameraCut || cameraChanged || state.resetPending || lightningEdgeOrActive
            }
          )
        : null;
      batch.aborts.push(() => state.fog.abort());
      const surfaceWeatherOn = weatherSnap.controls.surfaceWeatherEnabled;
      const precipitationOcclusionFrame = precipitationOcclusionEnabled
        ? state.precipitationOcclusion.stage(command, {
            active: true,
            cameraPositionWorld: [
              camera.worldMatrix[12]!,
              camera.worldMatrix[13]!,
              camera.worldMatrix[14]!
            ],
            worldToUnit: envSnap.worldToUnit,
            wetness: surfaceWeatherOn ? weatherSnap.surface.wetness : 0,
            puddleLevel: surfaceWeatherOn ? weatherSnap.surface.puddleLevel : 0,
            snowAccumulation: surfaceWeatherOn ? weatherSnap.surface.snowAccumulation : 0,
            rainIntensity:
              weatherSnap.precipitation.type === "rain" ? weatherSnap.precipitation.intensity : 0,
            timeSeconds: envSnap.timeSeconds,
            deltaSeconds: timeDeltaSeconds,
            revertClipmapCoat: captureAmortizationOff("revert.m5-weather-clipmap-coat"),
            snowSlopeThreshold: weatherSnap.surfaceTuning.snowSlopeThreshold,
            puddleScale: weatherSnap.surfaceTuning.puddleScale,
            rippleIntensity: weatherSnap.surfaceTuning.rippleIntensity,
            porosityDefault: weatherSnap.surfaceTuning.porosityDefault,
            sparkleIntensity: weatherSnap.surfaceTuning.sparkleIntensity,
            sceneRevision: runtime.shadingPublication.revision,
            instanceRevision: effectiveInstanceRevision,
            streamingRevision: job.streamingRuntime?.contentRevision ?? 0,
            runtime,
            sceneBindings: bindings.scene,
            mainExecution: job.prepared.execution,
            cameraBuffer: view.gpu_camera_state.buffer,
            demandFrameIndex: job.demandFrameIndex
          })
        : null;
      batch.aborts.push(() => state.precipitationOcclusion.abort());
      const precipitationFrame = precipitationEnabled
        ? state.precipitation.stage(command, {
            enabled: true,
            type: weatherSnap.precipitation.type,
            intensity: weatherSnap.precipitation.intensity,
            quality: weatherSnap.precipitation.quality,
            dropletSize: weatherSnap.precipitation.dropletSize,
            streakLength: weatherSnap.precipitation.streakLength,
            deltaSeconds: timeDeltaSeconds,
            timeSeconds: envSnap.timeSeconds,
            frameIndex,
            reset: cameraCut || cameraChanged || state.resetPending,
            outputWidth: state.outputWidth,
            outputHeight: state.outputHeight,
            camera,
            scene,
            environmentSnapshot: envSnap,
            wind: world.physical?.wind ?? null,
            occlusion: precipitationOcclusionFrame
          })
        : null;
      batch.aborts.push(() => state.precipitation.abort());
      const lightningBoltFrame = lightningBoltEnabled
        ? state.lightningBolt.stage({
            bolt: weatherSnap.lightning.activeBolt,
            flashIntensity: weatherSnap.lightning.envelope,
            outputWidth: state.outputWidth,
            outputHeight: state.outputHeight,
            worldToUnit: envSnap.worldToUnit,
            camera
          })
        : null;
      batch.aborts.push(() => state.lightningBolt.abort());
      const frameEnvironment = environmentView;
      const scenePost = scene.postProcess.snapshot;
      const nowPostMs = performance.now();
      if (this._lastPostProcessTimestampMs > 0) {
        const dtSec = (nowPostMs - this._lastPostProcessTimestampMs) * 0.001;
        if (dtSec > 0.001 && dtSec < 0.25) {
          this._lastPostProcessFps = Math.max(15, Math.min(240, 1 / dtSec));
        }
      }
      this._lastPostProcessTimestampMs = nowPostMs;
      const effectiveBloomEnabled = this.bloom_enabled && scenePost.bloom.enabled;
      const effectiveLensFlareEnabled =
        effectiveBloomEnabled && (this.lens_flare_enabled || scenePost.lensFlare.enabled);
      const effectiveToneMapping =
        scene.postProcess.isUserModified
          ? scenePost.colorGrading.toneMapping
          : this._displayToneMappingExplicit
            ? this._displayToneMapping
            : scenePost.colorGrading.toneMapping;
      const effectivePostProcess =
        effectiveToneMapping === scenePost.colorGrading.toneMapping &&
        (!this.lens_flare_enabled || scenePost.lensFlare.enabled)
          ? scenePost
          : Object.freeze({
              ...scenePost,
              colorGrading: Object.freeze({
                ...scenePost.colorGrading,
                toneMapping: effectiveToneMapping
              }),
              lensFlare:
                this.lens_flare_enabled && !scenePost.lensFlare.enabled
                  ? this._lensFlareSettings
                  : scenePost.lensFlare
            });
      const refractivePunctualSelection = (() => {
        if (!hasRefractiveCaustics && viewVisibility.preCulledCausticCasterCount === 0) {
          return {
            lights: undefined as
              | readonly import("../../shaders/lighting/solid_glass_refraction.js").SolidGlassPunctualLightInput[]
              | undefined,
            rectLights:undefined as readonly import("../lighting/RefractiveCausticsPass.js").CausticRectLightInput[]|undefined,
            preCulledEmitterCount: 0,
            hasPositivePunctual: false
          };
        }
        const disableCausticDemandCulling = captureSceneFieldCandidate() || !captureAmortizationOff("revert.transport-caustic-demand-truncate") || captureAmortizationOff("transport.disable-caustic-demand-culling");
        const camX = camera.worldMatrix[12]!;
        const camY = camera.worldMatrix[13]!;
        const camZ = camera.worldMatrix[14]!;
        const candidates: Array<{
          readonly score: number;
          readonly spec: import("../lighting/RefractiveCausticsPass.js").CausticPunctualLightInput;
        }> = [];
        const rectLights:import("../lighting/RefractiveCausticsPass.js").CausticRectLightInput[]=[];
        const actualRange=(value:number)=>Number.isFinite(value)&&value>0&&value<1e18?value:3.402823466e38;
        let preCulledEmitterCount = 0;
        let hasPositivePunctual = false;
        const overlapsAnyCausticCaster = (px: number, py: number, pz: number, range: number): boolean => {
          const r2 = range * range;
          for (const c of viewVisibility.refractiveCasters) {
            const cx = Math.max(c.min[0], Math.min(px, c.max[0]));
            const cy = Math.max(c.min[1], Math.min(py, c.max[1]));
            const cz = Math.max(c.min[2], Math.min(pz, c.max[2]));
            const d2 = (px - cx) ** 2 + (py - cy) ** 2 + (pz - cz) ** 2;
            if (d2 <= r2) {
              return true;
            }
          }
          for (const c of viewVisibility.preCulledCausticCasterBoxes) {
            const cx = Math.max(c.min[0], Math.min(px, c.max[0]));
            const cy = Math.max(c.min[1], Math.min(py, c.max[1]));
            const cz = Math.max(c.min[2], Math.min(pz, c.max[2]));
            const d2 = (px - cx) ** 2 + (py - cy) ** 2 + (pz - cz) ** 2;
            if (d2 <= r2) {
              return true;
            }
          }
          return false;
        };
        for (const light of scene.lights.elements) {
          const area=light as import("../../light/RectAreaLight.js").RectAreaLight;
          if(area.isRectAreaLight){
            // Same authoritative physical source already used by direct/GI.
            // Scratch record arrays are copied before the next light packs.
            const r=packRectAreaLightRecord(area);
            const rgb=[r.color[0]!,r.color[1]!,r.color[2]!] as const;
            const authoredDirectional=(r.flags&LIGHT_FLAG_AUTHORED_DIRECTIONAL)!==0;
            if(!rgb.some(v=>v>0)&&!authoredDirectional)continue;
            const pos=[r.position[0]!,r.position[1]!,r.position[2]!] as const;
            const right=[r.right_half[0]!,r.right_half[1]!,r.right_half[2]!] as const;
            const up=[r.up_half[0]!,r.up_half[1]!,r.up_half[2]!] as const;
            const range=actualRange(r.distance);
            // Receiver attenuation is applied after actual photon transport.
            // A caster-center range cut is only the explicit old capture,
            // never a physical positive-support exclusion.
            if(!disableCausticDemandCulling&&!overlapsAnyCausticCaster(...pos,range+Math.hypot(...right,...up)))continue;
            hasPositivePunctual=true;
            rectLights.push({position:pos,direction:[r.direction[0]!,r.direction[1]!,r.direction[2]!],rightHalf:right,upHalf:up,radiance:rgb,range,twoSided:(r.flags&LIGHT_FLAG_TWO_SIDED)!==0,smoothM2:r.quadratic_smooth,authoredDirectional,sourceId:light.id,sourceGeneration:scene.lights.version});
            continue;
          }
          const spot=light as import("../../light/SpotLight.js").SpotLight;
          const point=light as import("../../light/PointLight.js").PointLight;
          if(!spot.isSpotLight&&!point.isPointLight)continue;
          const sr=spot.isSpotLight?packSpotLightRecord(spot):null;
          const r=sr??packPointLightRecord(point);
          const cr=r.color[0]!,cg=r.color[1]!,cb=r.color[2]!;
          const peak=Math.max(cr,cg,cb);
          if(!(peak>0))continue;
          const px=r.position[0]!,py=r.position[1]!,pz=r.position[2]!;
          const smoothM2=r.quadratic_smooth;
          const effRange=actualRange(r.distance);
          if(!disableCausticDemandCulling&&!overlapsAnyCausticCaster(px,py,pz,effRange+Math.max(0,r.radius)))continue;
          hasPositivePunctual=true;
          if(!disableCausticDemandCulling&&peak<=1e-4){preCulledEmitterCount++;continue;}
          const distSq=(px-camX)**2+(py-camY)**2+(pz-camZ)**2;
          if(!disableCausticDemandCulling&&distSq>48*48){preCulledEmitterCount++;continue;}
          candidates.push({score:peak/Math.max(distSq,1),spec:{
            position:[px,py,pz],range:effRange,colorIntensity:[cr,cg,cb],isSpot:sr!==null,sourceId:light.id,sourceGeneration:scene.lights.version,
            direction:sr?[sr.direction[0]!,sr.direction[1]!,sr.direction[2]!]:[0,-1,0],
            cosOuter:sr?.coneCos??-1,invCosRange:sr?1/Math.max(sr.penumbraCos-sr.coneCos,1e-4):1,
            castsShadow:(r.flags&LIGHT_FLAG_SOURCE_SHADOW)!==0,radius:Math.max(0,r.radius),smoothM2
          }});
        }
        candidates.sort((a, b) => b.score - a.score);
        const maxLights = disableCausticDemandCulling ? candidates.length : 3;
        if (candidates.length > maxLights) {
          preCulledEmitterCount += candidates.length - maxLights;
        }
        return {
          lights: hasRefractiveCaustics ? candidates.slice(0, maxLights).map((c) => c.spec) : undefined,
          rectLights:hasRefractiveCaustics?rectLights:undefined,
          preCulledEmitterCount,
          hasPositivePunctual
        };
      })();
      let graphBindings: SceneFrameBindings = {
        kind: "scene",
        diagnosticsCounterBuffer: this._instrumentation.counterBuffer ?? runtime.counterSink,
        gi: giFrame,
        prevLit: state.prevLit,
        virtualTextures,
        ambientOcclusion: effectiveAmbientOcclusion,
        ambientOcclusionFarRadiusMeters: aoRadiusCoupling.farRadiusMeters,
        screenSpaceReflections: effectiveReflectionSettings,
        reflections: reflectionEnabled ? state.reflection : null,
        secondaryTransport:state.secondaryTransport,
        secondaryMediumBounds:viewVisibility.secondaryMediumBounds,
        reflectionOffPublication: fb !== null && !reflectionEnabled && runtime.nativeMaterials!.reflectionProfile !== "off" && state.surface.canUseReflectionOffFallback()
          ? runtime.nativeMaterials!.publication : undefined,
        reflectionReset:
          cameraCut ||
          cameraChanged ||
          lightningEdgeOrActive ||
          !state.seed.frame.previousValid ||
          (reflectionEnabled && effectiveAmbientOcclusionChanged),
        reflectionDebugLobe: this._reflectionDebugLobe,
        deviceEpoch: this.deviceEpoch,
        frameIndex,
        cameraRevision: state.cameraRevision,
        sceneRevision: runtime.shadingPublication.revision,
        instanceRevision: effectiveInstanceRevision,
        job,
        camera,
        view,
        hzb,
        depth: state.targets.depth,
        previousDepth: state.targets.hasDepthHistory ? state.targets.depthPrevious : undefined,
        swapchain: this.observationOutput(observation, batch).createView(),
        runtime,
        preExposure,
        nativeTaa: state.nativeTaa,
        temporalSeed: state.seed,
        aoSampleIndex: Math.max(0, sampleIndex - state.samplePhaseBase),
        radiometry: state.exposure,
        authoredBackground: Object.freeze({
          source: environmentSource,
          exposure: this._authoredBackgroundExposure,
          blur: this._authoredBackgroundBlur,
          timeSeconds: scene.physical_environment.timeSeconds
        }),
        displayToneMapping: effectiveToneMapping,
        postProcess: effectivePostProcess,
        postProcessFrameIndex: Math.max(0, sampleIndex - state.samplePhaseBase),
        presentCaptureFrameIndex: sampleIndex,
        postProcessActualFps: this._lastPostProcessFps,
        displayExposure: this.presentationExposure,
        lightingEnvironmentRevision:
          environmentSource === "authored"
            ? (environment.lights.authoredIbl.publicationRevision | 0x80000000) >>> 0
            : (environmentGeneration ?? world.physical?.state.active?.snapshot.generation ?? 0),
        lightingLightRevision: environment.lights.publicationRevision,
        lightingTopologyRevision: environment.lights.publicationTopologyRevision,
        restirReset: cameraCut || cameraChanged || !state.seed.frame.previousValid,
        frameJitter,
        unjitteredViewProj: (() => {
          const p = camera.projectionMatrix;
          const v = camera.viewMatrix;
          const out = new Float32Array(16);
          for (let col = 0; col < 4; col++) {
            const c = col * 4;
            const v0 = v[c]!;
            const v1 = v[c + 1]!;
            const v2 = v[c + 2]!;
            const v3 = v[c + 3]!;
            out[c] = p[0]! * v0 + p[4]! * v1 + p[8]! * v2 + p[12]! * v3;
            out[c + 1] = p[1]! * v0 + p[5]! * v1 + p[9]! * v2 + p[13]! * v3;
            out[c + 2] = p[2]! * v0 + p[6]! * v1 + p[10]! * v2 + p[14]! * v3;
            out[c + 3] = p[3]! * v0 + p[7]! * v1 + p[11]! * v2 + p[15]! * v3;
          }
          return out;
        })(),
        localLightWork,
        finalPixelLighting,
        localLightCounters: runtime.counterSink,
        lightingSunRevision: environmentGeneration ?? world.physical?.state.active?.snapshot.generation ?? 0,
        environment: frameEnvironment,
        fog: fogFrame,
        fogOwner: state.fog,
        worldQuery: worldQuerySnapshot,
        forwardShadowDemand,
        forwardVisibilityEnabled:this._shadowVisibilityEnabled,
        sharedShadowVolumeOwner: state.sharedShadowVolume,
        solidGlassRefractionOwner: state.solidGlassRefraction,
        refractiveCausticsOwner: state.refractiveCaustics,
        causticWorldBudgetBytes:()=>this._graphics.vram_governor.transportAvailableBytes,
        hasVisibleRefractiveSurface: viewVisibility.hasVisibleRefractiveSurface,
        maxVisibleRefractiveTilesHint: viewVisibility.maxVisibleRefractiveTilesHint,
        multiSlabRefractiveColsMask: viewVisibility.multiSlabRefractiveColsMask,
        hasMultipleRefractives: viewVisibility.hasMultipleRefractives,
        refractiveCasterBounds: hasRefractiveCaustics ? viewVisibility.refractiveCasterBounds : null,
        refractiveCasters: hasRefractiveCaustics ? viewVisibility.refractiveCasters : undefined,
        preCulledCausticCasterCount: viewVisibility.preCulledCausticCasterCount,
        unsupportedWorldCausticCasterCount:viewVisibility.unsupportedWorldCausticCasterCount,
        preCulledCausticEmitterCount: refractivePunctualSelection.preCulledEmitterCount,
        // Existing bounded caustic-emitter algorithm only (R6). Solid Glass now consumes
        // the complete actual LightDatabase publication, never this ranked shortlist.
        refractivePunctualLights: refractivePunctualSelection.lights,
        refractiveRectLights:refractivePunctualSelection.rectLights,
        transparentCasterBounds: viewVisibility.transparentCasterBounds,
        localLightsOverlapTransparentCasters: viewVisibility.localLightsOverlapTransparentCasters,
        maxVisibleReceiverDistM: viewVisibility.maxVisibleReceiverDistM,
        hasMovingInstances: (batch.motion.get(scene) ?? world.motionRevision) !== world.motionRevision,
        movingCasterBounds: batch.movingBounds.get(scene) ?? null,
        autoExposureEnabled: state.exposure.autoExposure,
        precipitationOcclusion: precipitationOcclusionFrame,
        precipitationOcclusionOwner: state.precipitationOcclusion,
        precipitation: precipitationFrame,
        precipitationOwner: state.precipitation,
        lightningBolt: lightningBoltFrame,
        lightningBoltOwner: state.lightningBolt,
        environmentSnapshot: envSnap,
        clouds: state.clouds,
        vsm: world.vsm,
        vsmFrame:
          vsmPreview === null
            ? null
            : {
                ...vsmPreview,
                generation: vsmGeneration.generation,
                projectionEpoch: vsmGeneration.projectionEpoch
              },
        vsmGeneration,
        vsmWpo,
        localVsm: localVsmPlan,
        independentSourceShadowsRequired: this._shadowVisibilityEnabled && runtime.nativeMaterials!.hasDeferredIndependent && environment.lights.hasShadowedLocalSources,
        authoredSourceShadowsRequired: this._shadowVisibilityEnabled && environment.lights.hasShadowedAuthoredRadiometry,
        localVsmOwner: this._localVsmPass,
        localVsmCamera: {
          inverseViewProjection: view.gpu_camera_state.view_projection_matrix_inverse,
          position: [camera.worldMatrix[12]!, camera.worldMatrix[13]!, camera.worldMatrix[14]!],
          tanHalfFovY: Math.tan(camera.fovRadians * 0.5)
        },
        finalizeVirtualTexture: this.isLastVirtualTextureView(observation, batch),
        vsmFirstView: firstWorldView,
        vsmAccumulateViews: family.length > 1
      };
      if (viewPrepare) {
        command.diagnostics!.endCpu(viewPrepare);
      }
      viewPrepare = null;
      if (firstFrame) {
        this.startup.firstSceneViewPrepareMs = performance.now() - firstPrepareStartedAt;
      }
      const program = this._programCache.getOrCreate({
        kind: "scene",
        intent: "present",
        viewFamily: "main",
        outputWidth: state.outputWidth,
        outputHeight: state.outputHeight,
        outputFormat: state.format,
        capabilityProfile: String(this.deviceEpoch),
        internalWidth: width,
        internalHeight: height,
        virtualGeometry: runtime.virtualGeometry !== null,
        virtualBankCount: runtime.virtualGeometry?.banks.length ?? 0,
        virtualTextureBanks: virtualTextures?.resources.length ?? 0,
        previousHzb: this.packed_visibility_hzb_enabled,
        currentHzbLateRecheck: job.prepared.currentHzbLateRecheck,
        activeSets,
        textureBankMask,
        hasLit,
        bootstrapShading,
        hasOpaqueLit: runtime.nativeMaterials!.hasOpaqueLit,
        hasTransparency,
        hasOit,
        ...(hasOit?{oitArenaBytes:state.transparency.oitLayerBytes(state.width,state.height)}:{}),
        hasSeparateTranslucency,
        hasRefractiveTransmission,
        hasRefractiveCaustics,
        hasImpostors:
          runtime.hasImpostors &&
          this._graphics.impostorAtlas.hasLayers &&
          scene.impostorSwitchPixels > 0 &&
          !bootstrapShading,
        hasGroundCover:
          scene.groundCoverSurface !== null &&
          scene.groundCoverLayers.some((l) => l.enabled) &&
          !bootstrapShading,
        hasSunShadow: (() => {
          const active = (() => {
            if (!hasLit || bootstrapShading || world.physical === null) return false;
            if (vsmEnabled) return true;
            if (!this._shadowVisibilityEnabled) return false;
            const gcActive =
              scene.groundCoverSurface !== null && scene.groundCoverLayers.some((l) => l.enabled);
            const cs = scene.contactShadows;
            const wanted = cs.enabled === true || (cs.enabled === "auto" && gcActive);
            if (!wanted) return false;
            const pe = scene.physical_environment;
            return pe.solarEnabled && pe.sunDirectionWorld[1] > -0.15;
          })();
          if (!active) {
            this._sunShadowPass.releaseResources();
          }
          const wantShv =
            world.physical !== null &&
            (Boolean(fogFrame?.froxelEnabled && fogFrame.snapshot.height.shadows) ||
              (!captureAmortizationOff("revert.m2-shv-decouple-fog") &&
                (hasOit || hasSeparateTranslucency) &&
                this._shadowVisibilityEnabled &&
                scene.physical_environment.solarEnabled &&
                scene.physical_environment.sunDirectionWorld[1]! > -0.15));
          if (!wantShv) {
            state.sharedShadowVolume.releaseResources();
          }
          if (!viewVisibility.hasVisibleRefractiveSurface) {
            state.solidGlassRefraction.releaseResources();
            state.secondaryTransport.releaseOpticalSamples();
          }
          if (viewVisibility.refractiveCasters.length === 0) {
            state.refractiveCaustics.releaseResources();
          }
          return active;
        })(),
        ...(giFrame === null ? {} : { globalIllumination: giFrame.owner.profile }),
        reflectionProfile,
        reflectionResolution: adaptiveReflRes,
        reflectionDebugLobe: this._reflectionDebugLobe,
        aoProfile:
          ambientOcclusion.enabled &&
          ambientOcclusion.strength > 0 &&
          runtime.nativeMaterials!.hasOpaqueLit &&
          activeSets.length > 0
            ? ambientOcclusion.mode
            : "off",
        shadowProfile: vsmEnabled ? world.vsm!.profile : hasLit ? "shadow-disabled" : "off",
        localShadows: Boolean(localVsmPlan?.active && world.vsm?.atlasDepth),
        physicalEnvironment: world.physical !== null,
        aerialPerspective:
          scene.physical_environment.source === "physical" &&
          scene.physical_environment.aerialPerspectiveEnabled,
        clouds: cloudsEnabled,
        fog: fogEnabled,
        fogRgbExtinction:fogFrame?.rgbExtinction===true,
        fogDirectionalIncident:fogFrame?.directionalIncident===true,
        precipitationOcclusion: precipitationOcclusionEnabled,
        precipitation: precipitationEnabled,
        lightningBolt: lightningBoltEnabled,
        environmentSource,
        fsr3Enabled: this.fsr3_enabled && descriptor.options.temporal !== false,
        bloomEnabled: effectiveBloomEnabled,
        lensFlareEnabled: effectiveLensFlareEnabled,
        localExposureEnabled: effectivePostProcess.localExposure.enabled,
        depthOfFieldEnabled: effectivePostProcess.depthOfField.enabled,
        motionBlurEnabled: effectivePostProcess.motionBlur.enabled,
        debugView: this._render_debug_view
      });
      const preCulledCausticsResult: import("../lighting/RefractiveCausticsPass.js").RefractiveCausticsEncodeResult | null =
        !hasRefractiveCaustics && viewVisibility.preCulledCausticCasterCount > 0
          ? (() => {
              const pe = scene.physical_environment;
              const sunPeak = pe.solarEnabled
                ? Math.max(pe.sunIrradiance[0]!, pe.sunIrradiance[1]!, pe.sunIrradiance[2]!)
                : 0;
              const sunSupport =
                world.physical !== null && pe.solarEnabled && sunPeak > 0 && pe.sunDirectionWorld[1]! > 0;
              const hasLightSupport =
                sunSupport ||
                refractivePunctualSelection.hasPositivePunctual ||
                refractivePunctualSelection.preCulledEmitterCount > 0;
              return Object.freeze({
                encoded: false,
                outcome: hasLightSupport ? ("demand-culled" as const) : ("known-zero" as const),
                qualification: hasLightSupport
                  ? ("provisional-approx" as const)
                  : ("known-zero" as const),
                emitterCount: 0,
                casterCount: 0,
                totalCasterCount: viewVisibility.preCulledCausticCasterCount,
                rangeCulledCasterCount: viewVisibility.preCulledCausticCasterCount,
                thresholdCulledEmitterCount: refractivePunctualSelection.preCulledEmitterCount,
                capTruncatedEmitterCount: 0,
                commandId: command.id,
                gpuVerified: !hasLightSupport,
                gpuPendingCount: hasLightSupport ? null : 0,
                reason: hasLightSupport
                  ? "physically illuminated refractive caustic casters culled by camera distance heuristic"
                  : "no active solar or punctual illumination for refractive casters"
              });
            })()
          : null;
      let startupReceipt: StartupOpticalReceipt | null = null;
      const isStartupOpticalAttempt =
        batch.observations[0] === observation &&
        this.startup.firstFullOpticalCompletedAtMs === null;
      const wantOpticalReceipt =
        isStartupOpticalAttempt ||
        (batch.observations[0] === observation && this._opticalQualificationReadbackEnabled);
      if (wantOpticalReceipt) {
        let receiptToken: object;
        if (isStartupOpticalAttempt) {
          const previous = this.startupOpticalSession;
          if (!previous || previous.scene !== scene || previous.view !== descriptor || previous.state !== state || previous.world !== world || previous.sceneEpoch !== state.sceneEpoch || previous.worldEpoch !== world.sceneEpoch || previous.deviceEpoch !== this.deviceEpoch) {
            this.startupOpticalSession = { scene, view: descriptor, state, world, sceneEpoch: state.sceneEpoch, worldEpoch: world.sceneEpoch, deviceEpoch: this.deviceEpoch, token: {},progress:new StartupOpticalDomainProgress() };
          }
          receiptToken = this.startupOpticalSession!.token;
        } else {
          receiptToken = {};
        }
        const demand: Partial<Record<OpticalDomain, readonly string[]>> = {};
        const worldConsumers: string[] = [];
        const actualDeferred = program.request.kind === "scene" && frameUsesDeferredGBuffer(program.request);
        const viewLit = runtime.nativeMaterials!.hasOpaqueLit && activeSets.length > 0;
        if (giConsumed && viewLit) { demand.gi = ["surface"]; if (worldQueryDemand.gi) worldConsumers.push("gi"); }
        if((giConsumed&&worldQueryDemand.gi)||forwardShadowDemand){
          const routes=runtime.nativeMaterials!.publication.transparentRoutes;
          if(hasOit&&routes.some(r=>r.order==="oit"&&!r.unlit&&!r.refractive))worldConsumers.push("forwardOit");
          if(hasSeparateTranslucency&&routes.some(r=>r.order==="separate"&&!r.unlit&&!r.refractive))worldConsumers.push("forwardSeparate");
        }
        if (requestedReflectionEnabled && viewLit) { demand.reflection = ["surface"]; if (worldQueryDemand.reflections) worldConsumers.push("reflection"); }
        if (requestedCloudsEnabled) demand.clouds = ["environment"];
        if (requestedFogEnabled) { demand.fog = ["environment"]; if (worldQueryDemand.fog && (scene.volumetrics.heightFog.shadows || giConsumed)) worldConsumers.push("fog"); }
        if (actualDeferred && program.request.kind === "scene" && program.request.hasSunShadow) { demand.sunShadow = ["surface"]; if (worldQueryDemand.shadows) worldConsumers.push("sun"); }
        const lights = environment.lights;
        // Actual transparent direct/indirect qualification belongs to its own current receiver product, not a fabricated opaque surface producer.
        if (actualDeferred && (lights.activeLocalLightIds.length > 0 || lights.directionalLights.count > 0)) {
          demand.localLights = ["surface"];
          if (worldQueryDemand.shadows && selectLocalLightRouting({ localLightCount: lights.activeLocalLightIds.length, hasDirectionalLights: lights.directionalLights.count > 0, hasShadowedRectAreaLights: lights.hasShadowedRectAreaLights, hasLocalShadows: Boolean(localVsmPlan?.active && world.vsm?.atlasDepth), hasTransmissiveShadowCasters: false, hasIndependentSourceClosures: runtime.nativeMaterials!.hasDeferredIndependent, hasAuthoredSourceRadiometry: lights.hasAuthoredSourceRadiometry, hasShadowedSpotCoverageRisk: lights.hasArmedShadowedSpotSources }) === "megaLightsV2") worldConsumers.push("local");
        }
        if(hasOit)demand.transparency=["environment"];
        if(hasSeparateTranslucency)demand.separate=["compose"];
        if (
          (hasRefractiveCaustics || preCulledCausticsResult !== null) &&
          actualDeferred &&
          (world.physical !== null || hasLit) &&
          this._render_debug_view !== RenderDebugViewValue.AmbientOcclusionTemporal
        ) {
          demand.caustics = ["resolve"];
        }
        if (hasRefractiveTransmission) { demand.glass = ["resolve"]; if (worldQueryDemand.glass) worldConsumers.push("glass"); }
        if (worldConsumers.length > 0) demand.world = worldConsumers;
        const scope = { command, scene, view: descriptor, session: receiptToken, frameIndex, sceneEpoch: state.sceneEpoch, deviceEpoch: this.deviceEpoch };
        startupReceipt = new StartupOpticalReceipt(scope, demand);
        state.secondaryTransport.gpuQualificationCommandId = command.id;
        state.secondaryTransport.explicitQualificationReadbackCommandId =
          this._opticalQualificationReadbackEnabled ? command.id : null;
        if (worldQuerySnapshot) {
          const support=worldQuerySnapshot.support;
          const geometryComplete=support!==null&&support.unrepresentedAssetCount===0&&support.unmatchedInstanceCount===0&&support.pendingInstanceCount===0;
          startupReceipt.produce("world", command, [worldQuerySnapshot], worldQuerySnapshot.command === command && worldQuerySnapshot.ready && worldQuerySnapshot.epochsConsistent && worldQuerySnapshot.generation !== null && worldQuerySnapshot.query !== null&&geometryComplete,
            !geometryComplete?"required source geometry not represented":worldQuerySnapshot.qualificationFailure ?? worldQuerySnapshot.unreadyReason);
        }
        if (preCulledCausticsResult !== null && demand.caustics) {
          const valid = preCulledCausticsResult.qualification === "known-zero";
          startupReceipt.produce(
            "caustics",
            command,
            [preCulledCausticsResult],
            valid,
            preCulledCausticsResult.reason,
            preCulledCausticsResult.qualification
          );
          startupReceipt.consume(
            "caustics",
            "resolve",
            command,
            [preCulledCausticsResult],
            valid,
            preCulledCausticsResult.reason,
            preCulledCausticsResult.qualification
          );
        }
        const domainProgress=isStartupOpticalAttempt?this.startupOpticalSession?.progress:null;
        graphBindings = { ...graphBindings, startupOpticalReceipt: startupReceipt, startupOpticalQualificationRequired:isStartupOpticalAttempt,
          startupOrdinaryOpticalDomains:domainProgress?{reflection:domainProgress.allowsOrdinary("reflection"),glass:domainProgress.allowsOrdinary("glass")}:undefined };
      } else {
        state.secondaryTransport.gpuQualificationCommandId = null;
        state.secondaryTransport.explicitQualificationReadbackCommandId = null;
      }
      assertFrameProgramBindings(program, graphBindings);
      // The compiled Surface recipe captures immutable code/layout ownership.
      // Numeric edits remain late-bound; a replacement publication must never
      // reuse the previous owner's code buffers or liveness capacity.
      const visibilityDiagnostics = command.diagnostics?.visibilityDiagnostics ?? false;
      const graphKey = `view:${descriptor.id}/${state.identity}|${program.key}|vsm:${world.vsm?.namespace ?? 0}|ae:${state.exposure.autoExposure ? 1 : 0}|appearance:${materialPublication.identity}/${materialPublication.revision}|geometry:${runtime.virtualGeometry?.bindingEpoch ?? "none"}|diagnostics:${this.diagnosticLayoutKey(visibilityDiagnostics)}|hs:${this._hotSwapEpoch}`;
      const compiled = this._graphCache.getOrCreate(
        graphKey,
        () => {
          const startedAt = firstFrame ? performance.now() : 0;
          const compiled = lowerFrameProgram(
            program,
            graphBindings,
            this.frameProgramOwners(visibilityDiagnostics, state, world)
          );
          if (firstFrame) {
            this.startup.firstGraphLowerMs = performance.now() - startedAt;
          }
          return compiled;
        },
        {
          hit: () => command.diagnostics?.add(RendererMetric.GraphCacheHit, 1),
          miss: () => command.diagnostics?.add(RendererMetric.GraphCacheMiss, 1),
          evict: () => command.diagnostics?.add(RendererMetric.GraphCacheEviction, 1)
        }
      );
      this._lastFrameGraph = Object.freeze({
        cacheKey: graphKey,
        compiled,
        program: {
          products: program.products,
          facts: program.facts,
          stages: program.stages,
          bindingRoles: program.bindingRoles
        }
      });
      const firstEncodeStartedAt = firstFrame ? performance.now() : 0;
      command.encodeCompiledGraph(compiled, graphBindings);
      if (!localLightWork) {
        command.diagnostics?.hostFact("lighting.admittedLocalLights", null);
      }
      command.diagnostics?.hostFact("gi.active", giFrame === null ? null : Number(giFrame.active));
      if (firstFrame) {
        this.startup.firstEncodeMs = performance.now() - firstEncodeStartedAt;
      }
      if (streaming && vsmEnabled) {
        streaming.encodePublicationCostReadback(
          command,
          world.vsm!.allocation!,
          world.vsm!.rasterStatus!,
          frameIndex,
          world.vsm!.overflowCounters!,
          scene
        );
      }
      state.seed.assertCompleteFrame();
      if(startupReceipt?.wants("world")&&worldQuerySnapshot?.query){
        const queries=new Set([worldQuerySnapshot.query,...(worldQuerySnapshot.inlineQuery?[worldQuerySnapshot.inlineQuery]:[])]);
        for(const query of queries)startupReceipt.qualifyGpu("world",command,query.missingGeometryQualification(command),"current exact query encountered missing source geometry");
      }
      const opticalVerdict = startupReceipt?.seal(!bootstrapShading && fb === null && !materialSwitchDeferred, true) ?? null;
      const snapshotOpticalQualification = (
        verdict: OpticalFrameVerdict | null,
        gpuSettled: boolean
      ): NonNullable<Renderer["_lastOpticalQualification"]> => {
        const secondaryDomains: Partial<
          Record<
            import("../gi/SecondaryTransport.js").SecondaryTransportDomain,
            import("../gi/SecondaryTransport.js").SecondaryDomainTaskReceipt
          >
        > = {};
        for (const [domain, receipt] of state.secondaryTransport.lastDomainReceipts) {
          if (receipt.commandId === command.id) {
            secondaryDomains[domain] = receipt;
          }
        }
        return Object.freeze({
          commandId: command.id,
          frameIndex,
          gpuQualified: verdict !== null && (gpuSettled || !startupReceipt!.hasGpuQualifications),
          opticalComplete:
            verdict !== null && (gpuSettled || !startupReceipt!.hasGpuQualifications)
              ? verdict.complete
              : null,
          opticalReasons: verdict?.reasons ?? null,
          caustics: hasRefractiveCaustics
            ? state.refractiveCaustics.lastEncodeResult
            : preCulledCausticsResult,
          giGapStats:
            state.surface.deferredLighting?.lastGiGapStats?.commandId === command.id
              ? state.surface.deferredLighting.lastGiGapStats
              : null,
          secondaryAdmission: state.secondaryTransport.lastAdmissionDecision,
          secondaryDomains: Object.freeze(secondaryDomains),
          startupDomainQualifications: verdict?.domainQualifications ?? null
        });
      };
      const initialQualification = snapshotOpticalQualification(opticalVerdict, false);
      this._lastOpticalQualification = initialQualification;
      const qualifiedOptical = opticalVerdict
        ? startupReceipt!.afterGpu(opticalVerdict)
        : Promise.resolve(null);
      this._pendingOpticalQualification = opticalVerdict
        ? qualifiedOptical.then((settled) => {
            const finalized = snapshotOpticalQualification(settled, true);
            if ((this._lastOpticalQualification?.commandId ?? -1) <= command.id) {
              this._lastOpticalQualification = finalized;
            }
            return finalized;
          })
        : Promise.resolve(initialQualification);
      command.diagnostics?.hostFact("temporal.historyInputValid", Number(state.seed.inputHistoryValid));
      if (temporalPolicy !== "bypass") {
        state.temporal.markProduced("color");
      }
      state.temporal.markProduced("identity");
      view.finish_frame(command, sampleIndex);
      firstCompletionJob = firstFrame
        ? this.devtools.beginObservedJob(
            "Renderer",
            "first-scene-submit-complete",
            command.diagnostics?.frame ?? null
          )
        : null;
      feedbackJob =
        streaming && (this.devtools.mode === "capture" || frameIndex % 30 === 0)
          ? this.devtools.beginObservedJob("GeometryPageStreamingRuntime", "feedback-consume", command.diagnostics?.frame ?? null)
          : null;
      batch.commits.push((fence) => {
        state.resetPending = false;
        state.aoKey = effectiveAmbientOcclusionKey;
        state.reflectionColorKey = effectiveReflectionColorKey;
        state.bootstrapShading = bootstrapShading;
        if(reflectionEnabled){this.committedReflectionFrameSettings.set(state,frameReflectionSettings);this.lastCommittedReflectionFrameSettings=frameReflectionSettings;}
        if(!bootstrapShading){this.committedAoFrameSettings.set(state,ambientOcclusion);this.lastCommittedAoFrameSettings=ambientOcclusion;}
        if(!bootstrapShading&&!materialSwitchDeferred&&fb===null){
          const requested=this.readyRequestedHotToggles.get(state);
          if(requested&&requested.runtimeHandle===runtime.instanceHandle&&requested.worldIdentity===world.identity)state.lastReadyHotToggles=requested;
        }
        if (firstWorldView && bootstrapShading) this.startFullSurfaceUpgrade(scene, runtime);
        const sourceAttachment = this.releaseAttachments.get(scene);
        if (firstWorldView && sourceAttachment && (sourceAttachment.attachment?.remaining || firstFrame)) {
          void fence.then(() => {
            if (this.releaseAttachments.get(scene) !== sourceAttachment) {
              return;
            }
            sourceAttachment.attachment?.finishStartup?.();
            if (!bootstrapShading) {
              this.advanceRelease(scene);
            }
          }, () => undefined);
        }
        if (firstWorldView && refinement && !refinement.isSettled) {
          const submittedAt = command.submittedAtMs ?? performance.now();
          const previous = this.lastStartupSceneSubmitAt;
          this.startup.sceneSubmissions++;
          if (previous !== null && this.startup.firstCompletedAtMs !== null) {
            const gap = submittedAt - previous;
            this.startup.sceneSubmitGapsOver50Ms += Number(gap >= 50);
            this.startup.maxSceneSubmitGapMs = Math.max(this.startup.maxSceneSubmitGapMs, gap);
          }
          this.lastStartupSceneSubmitAt = submittedAt;
        }
        // Freeze the actual frame receipt at submit; both historical fence branches use one predicate.
        if (isStartupOpticalAttempt && opticalVerdict) {
          const { scope, ...evidence } = opticalVerdict;
          this.startup.lastOpticalReceipt = { frameIndex: scope.frameIndex, ...evidence,
            ...(evidence.complete&&startupReceipt!.hasGpuQualifications?{complete:false,reasons:["same-frame physical qualification pending"]}:{}) };
        }
        const completeOptical = (verdict: OpticalFrameVerdict | null, now: number): void => {
          if (!isStartupOpticalAttempt) return;
          const session = this.startupOpticalSession;
          if(verdict&&!verdict.complete&&session&&verdict.scope.session===session.token&&this.startup.lastOpticalReceipt?.frameIndex===verdict.scope.frameIndex){const {scope,...evidence}=verdict;this.startup.lastOpticalReceipt={frameIndex:scope.frameIndex,...evidence};}
          if (!verdict || !session || !startupReceipt || this._destroyed || this._deviceLost || descriptor.disposed || scene.disposed || descriptor.scene !== scene || session.worldEpoch !== world.sceneEpoch || state.historyRuntime?.instanceHandle !== runtime.instanceHandle) return;
          const current={ scene, view: descriptor, session: session.token, sceneEpoch: state.sceneEpoch, deviceEpoch: this.deviceEpoch };
          session.progress.observe(startupReceipt,verdict,current);
          if(!canCompleteStartupOptical(verdict,current))return;
          const { scope, ...evidence } = verdict;
          this.startup.lastOpticalReceipt = { frameIndex: scope.frameIndex, ...evidence };
          this.startup.firstFullOpticalCompletedAtMs ??= now;
          this.startupOpticalSession = null;
        };
        // Each actual strict domain proof settles independently; an
        // unrelated readback/pending owner cannot hold a completed consumer.
        // Whole-frame firstFull still uses the original aggregate predicate.
        if(isStartupOpticalAttempt&&startupReceipt&&opticalVerdict){
          const receipt=startupReceipt,verdict=opticalVerdict;
          for(const domain of ["reflection","glass"] as const)if(receipt.wants(domain)){
            void fence.then(()=>receipt.afterGpuStrictDomain(verdict,domain).then(proof=>{
              const session=this.startupOpticalSession;
              if(!proof||!session||this._destroyed||this._deviceLost||descriptor.disposed||scene.disposed||descriptor.scene!==scene||session.worldEpoch!==world.sceneEpoch||state.historyRuntime?.instanceHandle!==runtime.instanceHandle)return;
              session.progress.observeDomain(receipt,proof,{scene,view:descriptor,session:session.token,sceneEpoch:state.sceneEpoch,deviceEpoch:this.deviceEpoch});
            }),()=>undefined);
          }
          void fence.then(()=>qualifiedOptical.then(v=>completeOptical(v,performance.now())),()=>undefined);
        }
        if (firstFrame) {
          this.startup.firstFinishMs = command.finishCpuMs;
          this.startup.firstSubmitMs = command.submitCpuMs;
          this.startup.firstSubmittedAtMs = command.submittedAtMs;
          void command.gpuDone.then(
            () => {
              const now = performance.now();
              this.startup.firstCompletedAtMs ??= now;
              if (!bootstrapShading) {
                this.startup.firstFullMaterialCompletedAtMs ??= now;
              }
              this.startup.firstQueueCompletionMs ??= now - command.submittedAtMs!;
              this.devtools.endObservedJob(firstCompletionJob, "succeeded");
            },
            (error) => this.devtools.endObservedJob(firstCompletionJob, "failed", String(error))
          );
        } else if (
          !bootstrapShading &&
          ((firstWorldView && this.startup.firstFullMaterialCompletedAtMs === null) ||
            (opticalVerdict?.complete && this.startup.firstFullOpticalCompletedAtMs === null))
        ) {
          void fence.then(() => {
            const now = performance.now();
            if (firstWorldView) this.startup.firstFullMaterialCompletedAtMs ??= now;
          }, () => undefined);
        }
        // Domain retirement happens only after the replacement command submits.
        // Abort leaves the previous domain and its exact committed role intact.
        if (temporalPolicy !== "bypass") {
          state.nativeTaa.commit(command.gpuDone);
        } else {
          state.nativeTaa.releaseHistory();
        }
        state.temporalPolicy = temporalPolicy;
        commitCaptureTaps(["present.input"]);
        state.surface.commit(command.gpuDone);
        if (!runtime.nativeMaterials!.hasTransparency || runtime.transparentInstanceCount === 0) {
          state.transparency.releaseFrameResources(command.gpuDone);
        }
        if (!reflectionEnabled && !requestedReflectionEnabled && !bootstrapShading) {
          this.retireReflections(command.gpuDone, state);
          state.reflectionReady = null;
          state.reflectionInitialization++;
          this._sssrDebug.releaseBindings();
        }
        if (giFrame === null && !reflectionEnabled && !requestedReflectionEnabled && !bootstrapShading) {
          state.prevLit.release(command.gpuDone);
        }
        if (!effectiveBloomEnabled && !bootstrapShading) {
          this._bloom.release(command.gpuDone);
        }
        if (!hasLit && !fogEnabled && !requestedFogEnabled) {
          state.localLights.releaseFrameResources();
          state.lighting.releaseFrameResources();
        }
        state.environmentSourceKey = environmentSourceKey;
        if (!cloudsEnabled && !requestedCloudsEnabled && !bootstrapShading) {
          state.clouds.release(command.gpuDone);
          world.physical?.clouds.releaseIdle(command.gpuDone);
        }
        if (fogEnabled) {
          state.fog.commit(command.gpuDone);
        } else if (!requestedFogEnabled && !bootstrapShading) {
          state.fog.release(command.gpuDone);
        }
        if (!fogEnabled && !requestedFogEnabled && !precipitationEnabled && !bootstrapShading) {
          world.physical?.wind.release(command.gpuDone);
        }
        if (precipitationOcclusionEnabled) {
          state.precipitationOcclusion.commit();
        } else {
          state.precipitationOcclusion.release(command.gpuDone);
        }
        if (precipitationEnabled) {
          state.precipitation.commit();
        } else {
          state.precipitation.release(command.gpuDone);
        }
        if (lightningBoltEnabled) {
          state.lightningBolt.commit();
        } else {
          state.lightningBolt.release(command.gpuDone);
        }
        state.exposure.commit(command.gpuDone);
        state.temporal.commit(sampleIndex);
        temporalActive = false;
        if (firstWorldView && environmentGeneration !== undefined && environmentGeneration !== null)
          world.physical?.commit(environmentGeneration, command.gpuDone);
        if (environmentGeneration !== undefined && environmentGeneration !== null) {
          world.physical?.luts.retireCompleted(command.gpuDone);
        }
        if (streaming) {
          const feedbackEpoch = this.deviceEpoch;
          void command.gpuDone.then(
            () => {
              if (firstWorldView && refinement && this._sceneRefinement.get(scene) === refinement) {
                refinement.frameCompleted(performance.now());
              }
            },
            () => undefined
          );
          // The 2 ms startup staging budget lasts while coarse models are still
          // publishing. Afterwards a world is streaming, not starting up: give
          // page staging the frame headroom (less while the camera moves).
          if ((this._publications.get(scene)?.pendingModels ?? 0) === 0) {
            this._budgetedStartupScenes.delete(scene);
          }
          const stagingBudgetMs = this._budgetedStartupScenes.has(scene)
            ? STARTUP_STAGING_BUDGET_MS
            : streaming.cameraState === "moving"
              ? MOVING_STAGING_BUDGET_MS
              : STABLE_STAGING_BUDGET_MS;
          void streaming
            .consumeAfterCompletion(frameIndex, command.gpuDone, undefined, stagingBudgetMs)
            .then(() => {
              if (this.deviceEpoch !== feedbackEpoch || this._destroyed || this._deviceLost) return;
              if (
                feedbackJob &&
                feedbackJob.deviceEpoch === this.devtools.deviceEpoch &&
                this.devtools.acceptsObservations &&
                !this._deviceLost &&
                !this._destroyed
              ) {
                this._instrumentation.observations.geometry(streaming.evidence());
              }
              this.devtools.endObservedJob(feedbackJob, "succeeded");
              if (!firstWorldView || !refinement || this._sceneRefinement.get(scene) !== refinement) {
                return;
              }
              const observed = streaming.refinementState(undefined, scene);
              const textureState = virtualTextures?.state();
              const publicationError = this._publications.get(scene)?.error;
              refinement.completed(
                {
                  frame: frameIndex,
                  mainFrame: observed.mainFrame,
                  shadowFrame: observed.shadowFrame,
                  mainComplete: observed.mainComplete,
                  shadowComplete: observed.shadowComplete,
                  shadowRequired: vsmEnabled,
                  vsmFrame: observed.vsmFrame,
                  vsmValid: observed.vsmValid,
                  bootstrapShading,
                  texturesFull:
                    this._graphics.texture_residency.fullyResident(runtime.materials) &&
                    (textureState?.complete ?? true),
                  textureFrame: textureState?.frame,
                  pendingGeometry: observed.pending + (this._publications.get(scene)?.pendingModels ?? 0) +
                    Number(this.releaseAttachments.get(scene)?.attachment?.remaining === true ||
                      this.releaseAttachments.get(scene)?.pending !== undefined),
                  stagedGeometry: observed.staged,
                  limited:
                    observed.qualityTargetUnmet ||
                    observed.blockedUploads > 0 ||
                    (vsmEnabled && observed.vsmLimited) ||
                    (textureState?.limited ?? false),
                  error: publicationError instanceof Error
                    ? publicationError.message
                    : publicationError !== undefined
                      ? String(publicationError)
                      : observed.error ?? textureState?.error ?? null
                },
                performance.now()
              );
            })
            .catch((error) => {
              this.devtools.endObservedJob(
                feedbackJob,
                "failed",
                error instanceof Error ? error.message : String(error)
              );
              if (this.deviceEpoch === feedbackEpoch && !this._deviceLost && !this._destroyed) {
                this._geometryStreamingError = error instanceof Error ? error.message : String(error);
                refinement?.fail(error);
                console.error("Geometry streaming failed", error);
              }
            });
        }
        state.worldBaseline = batch.motion.get(scene) ?? world.motionRevision;
        world.motionRevision = state.worldBaseline;
        world.lastFence = fence;
        state.frameCount++;
        state.lastFence = fence;
      });
      return true;
    } catch (error) {
      throw error;
    } finally {
      if (viewPrepare) {
        command.diagnostics!.endCpu(viewPrepare);
      }
    }
  }

  /**
   * Bakes a macro-tree prototype (Mesh, Geometry, or multi-submesh list) into this
   * renderer's device-owned OctahedralImpostorAtlas and returns an immutable handle
   * attachable to `Geometry.impostor` / `Mesh.impostor`.
   */
  bakeOctahedralImpostor(
    input: Mesh | Geometry | readonly ImpostorBakeSubmesh[],
    options?: BakeOctahedralImpostorOptions
  ): OctahedralImpostorHandle {
    if (!this._graphics) {
      throw new Error("Renderer must be initialized before baking octahedral impostors");
    }
    return bakeOctahedralImpostor(this._graphics, input, options);
  }

  /**
   * Uploads offline pre-baked mip-0 octahedral impostor layers directly into this
   * renderer's OctahedralImpostorAtlas and builds AlphaCoverage mipmaps on GPU in one batch.
   */
  uploadPrebakedOctahedralImpostors(
    bundle: PrebakedOctahedralImpostorBundle,
    options?: UploadPrebakedOctahedralImpostorsOptions
  ): readonly OctahedralImpostorHandle[] {
    if (!this._graphics) {
      throw new Error("Renderer must be initialized before uploading prebaked octahedral impostors");
    }
    return uploadPrebakedOctahedralImpostors(this._graphics, bundle, options);
  }

  /** Offline tooling helper: reads back mip-0 atlas planes of a baked octahedral impostor layer. */
  readbackOctahedralImpostorMip0(
    handle: OctahedralImpostorHandle
  ): Promise<OctahedralImpostorMip0Readback> {
    if (!this._graphics) {
      throw new Error("Renderer must be initialized before reading back octahedral impostors");
    }
    return readbackOctahedralImpostorMip0(this._graphics, handle);
  }

  private renderEmptyScene(
    observation: ViewObservation,
    batch: ViewFrameBatch,
    deltaSeconds: number
  ): boolean {
    return renderEmptySceneFrame(
      {
        device: this.device,
        graphics: this._graphics,
        environments: this._environments,
        views: this._views,
        graphCache: this._graphCache,
        environmentResolve: this._environmentResolve,
        bloom: this._bloom,
        fsr3Enabled: this.fsr3_enabled,
        bloomEnabled: this.bloom_enabled,
        lensFlareEnabled: this.bloom_enabled && this.lens_flare_enabled,
        frameCount: this.frame_count,
        deviceEpoch: this.deviceEpoch,
        authoredBackgroundExposure: this._authoredBackgroundExposure,
        authoredBackgroundBlur: this._authoredBackgroundBlur,
        displayToneMapping: this._displayToneMapping,
        observationOutput: (o, b) => this.observationOutput(o, b),
        presentFor: (format) => this.presentFor(format),
        retireReflections: (fence, state) => this.retireReflections(fence, state)
      },
      observation,
      batch,
      deltaSeconds
    );
  }

  private renderViewsFrame(
    observations: readonly ViewObservation[],
    timeDeltaSeconds: number
  ): boolean {
    const frameIndex = this._frame_count;
    PipelineCompilationQueue.forDevice(this.device).setCurrentFrame(frameIndex);
    const diagnosticFrame = this.beginDiagnostics(frameIndex);
    let frame: FrameEncoding;
    try {
      frame = this._frameCoordinator.beginFrame(frameIndex, "Renderer/visibility-frame", diagnosticFrame);
    } catch (error) {
      if (diagnosticFrame && this.devtools.isAttemptOpen(diagnosticFrame)) {
        this.devtools.endAttempt(diagnosticFrame, "aborted");
      }
      throw error;
    }
    const command = frame.command;
    const batch: ViewFrameBatch = {
      frame,
      worlds: new Set(),
      targets: new Map(),
      commits: [],
      aborts: [],
      vsm: new Map(),
      motion: new Map(),
      movingBounds: new Map(),
      worldEnvironment: new Map(),
      environmentSnapshots: new Map(),
      mediaSnapshots: new Map(),
      devicePrepared: new Set(),
      heavyEvent: null,
      observations
    };
    let failed = false;
    command.observeSubmission({
      submitted: (fence) => {
        this._frame_count++;
      },
      aborted: (cause) => {
        const failures: unknown[] = [];
        for (const abort of batch.aborts.reverse()) {
          try {
            abort(cause);
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) {
          throw new AggregateError(failures, "View frame abort failed");
        }
      },
      failed: () => {
        this._deviceLost = true;
      }
    });
    try {
      this._devtoolsPort?.observeCommand(command, diagnosticFrame);
      // Admission precedes any LUT/IBL candidate creation or scene encoding.
      for (const scene of new Set(observations.map((observation) => observation.scene))) {
        batch.mediaSnapshots.set(scene, scene.volumetrics.snapshot());
        const baseEnvSnapshot = scene.physical_environment.snapshot();
        const fogFroxelActive =
          scene.volumetrics.enabled && scene.volumetrics.heightFog.froxelEnabled;
        const desiredAerialStartKm = fogFroxelActive
          ? scene.volumetrics.heightFog.froxelMaxDistance * 0.001
          : 0.0;
        const baseOptical = resolveAtmosphereOpticalProfile(baseEnvSnapshot);
        batch.environmentSnapshots.set(
          scene,
          baseOptical.aerialStartDistanceKm === desiredAerialStartKm
            ? {
                ...baseEnvSnapshot,
                mediaEnabled: scene.volumetrics.enabled
              }
            : {
                ...baseEnvSnapshot,
                mediaEnabled: scene.volumetrics.enabled,
                optical: {
                  ...baseOptical,
                  aerialStartDistanceKm: desiredAerialStartKm
                }
              }
        );
        const probes = new Set<string>();
        for (const observation of observations) {
          if (
            observation.scene === scene &&
            ((scene.physical_environment.source === "physical" &&
              this._graphics.render_world_if_created?.runtime(scene)?.nativeMaterials?.hasLit) ||
              scene.physical_environment.weather.snapshot().enabled ||
              scene.volumetrics.enabled)
          ) {
            const matrix = observation.state.camera.worldMatrix;
            probes.add([matrix[12]!, matrix[13]!, matrix[14]!].map(Math.fround).join(","));
          }
        }
        if (probes.size > 4) {
          throw new RangeError("Physical sky batch exceeds four admitted probe scopes");
        }
      }
      for (const observation of observations) {
        this.renderFrame(observation, batch, timeDeltaSeconds);
      }
      // Canvas textures expire at presentation; acquire them after every View.
      for (const observation of observations) {
        this.encodeObservationOutput(observation, batch);
      }
      const convenience = observations.find((o) => o.view === this.pendingDefaultView);
      if (convenience) {
        batch.commits.push(() => {
          const old = this.defaultView;
          this.defaultView = convenience.view;
          this.pendingDefaultView = null;
          this._defaultViewState = convenience.state;
          if (old) {
            queueMicrotask(() => old.dispose());
          }
        });
      }
      for (const commit of batch.commits) {
        command.observeSubmission({ submitted: commit, aborted: () => {}, failed: () => {} });
      }
      if (!this.observationsCurrent(observations)) {
        throw new Error("Observation changed during frame preparation; retry the frame");
      }
      this._frameCoordinator.submitFrame(frame);
      this.onFrameFinished.send1(this._frame_count);
      return true;
    } catch (error) {
      failed = true;
      if (!command.closed) {
        this._frameCoordinator.abortFrame(frame, error);
      }
      throw error;
    } finally {
      command.diagnostics?.end(
        command.wasSubmitted ? (failed ? "submitted-with-error" : "submitted") : "aborted"
      );
    }
  }

  private retireReflections(fence: Promise<void>, state = this._defaultViewState): void {
    if (state.reflection === null) return;
    state.reflection.destroy();
    state.reflection = null;
    const release = (): void => {
      if (state.reflectionRetirement === retirement) state.reflectionRetirement = null;
    };
    const retirement = fence.then(release, release);
    state.reflectionRetirement = retirement;
  }

  destroy(): void {
    this._explicitlyDestroyed = true;
    for (const view of [...this.ownedViews]) {
      view.dispose();
    }
    this._recoveryScenes = null;
    this.detachReleaseSources();
    for (const release of this.recoveryContentRetains.splice(0)) release();
    this.shutdown();
  }

  private detachReleaseSources(): void {
    for (const source of this.releaseAttachments.values()) {
      source.lifetime.abort(new Error("Renderer destroyed during scene streaming"));
      void Promise.resolve(source.pending).finally(() => source.attachment?.detach()).catch(() => undefined);
    }
    this.releaseAttachments.clear();
  }

  private shutdown(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this.publicationCommand && !this.publicationCommand.closed) {
      this.publicationCommand.abort(new Error("Renderer destroyed during world publication"));
    }
    this.publicationCommand = undefined;
    // Revoke unsubmitted frame trailers before their material/world owners are
    // destroyed. Their abort callbacks restore the existing publication chain.
    this._frameCoordinator?.destroy();
    for (const progress of this._sceneRefinement.values()) {
      progress.cancel();
    }
    this._sceneRefinement.clear();
    if (!this._recoveryScenes || this._explicitlyDestroyed) {
      this.detachReleaseSources();
    }
    for (const scene of this.observedScenes) {
      scene.onDisposed.remove(this.onSceneDisposed, this);
    }
    this.observedScenes.clear();
    this.sceneRetirements.clear();
    this.texturePreparationAbort.abort(new Error("Renderer destroyed during texture preparation"));
    if (this.imagePreparationCommand && !this.imagePreparationCommand.closed) {
      this.imagePreparationCommand.abort(new Error("Renderer destroyed during image bootstrap"));
    }
    this.imagePreparationCommand = undefined;
    this.imagePreparationCount = 0;
    this._deviceLost = true;
    for (const state of new Set([
      this._defaultViewState,
      ...this.viewStates.values(),
      ...this.retiredViewStates
    ])) {
      state?.destroy();
    }
    this.viewStates.clear();
    this.retiredViewStates.clear();
    for (const world of this.worldStates.values()) {
      world.destroy();
    }
    this.worldStates.clear();
    this.worldTemplateTaken = false;
    this.viewOutput?.destroy();
    this.viewOutputReady.clear();
    for (const present of this.presents.values()) {
      present.destroy();
    }
    this.presents.clear();
    this.configuredTargets = new WeakSet();
    this._visibilityFeature?.destroy();
    this._environmentResolve?.destroy();
    this._impostorPass?.destroy();
    this._groundCoverPass?.destroy();
    this._sunShadowPass?.destroy();
    this._sssrDebug?.releaseBindings();
    this._bloom?.destroy();
    this._localExposure?.destroy();
    this._depthOfField?.destroy();
    this._motionBlur?.destroy();
    this._renderDebugViewPass?.destroy();
    this._vsm?.destroy();
    this._vsm = null;
    this._vsmDepthBounds?.destroy();
    this._vsmInvalidation?.destroy();
    this._vsmReceiverDemand?.destroy();
    this._vsmAllocatePages?.destroy();
    this._vsmAtlasRaster?.destroy();
    this._localVsmPass?.destroy();
    this._views?.destroy();
    this._environments?.destroy();
    this._environmentRuntime?.destroy();
    this._environmentRuntime = null;
    this._graphCache.destroy();
    this._programCache.clear();
    this._graphics?.destroy();
    for (const publication of this._publications.values()) {
      void publication.dispose(Promise.resolve()).catch(() => undefined);
    }
    this._publications.clear();
    for (const publication of this.retiringPublications) {
      void publication.dispose(Promise.resolve()).catch(() => undefined);
    }
    this.retiringPublications.clear();
    this._modelResidency?.destroy();
    this._modelResidency = undefined;
    this._streamingCameraMatrices.clear();
    if (this._ownsDevice) this.device?.destroy();
  }

  /** Same application facade, new device epoch. An injected-device host must
   * explicitly supply its replacement device and originating adapter. */
  recoverAfterDeviceLoss(options: { device?: GPUDevice; adapter?: GPUAdapter } = {}): Promise<Renderer> {
    if (this._recoveryPromise) return this._recoveryPromise;
    if (this._explicitlyDestroyed) return Promise.reject(new Error("Destroyed Renderer cannot recover"));
    if (!this._deviceLost || !this._initializationConfig)
      return Promise.reject(new Error("Recovery requires an initialized lost device"));
    if (!this._ownsDevice && (!options.device || !options.adapter)) {
      return Promise.reject(
        new Error("Caller-owned device recovery requires an explicit replacement device and adapter")
      );
    }
    if (options.device === this.device) return Promise.reject(new Error("Recovery requires a new GPUDevice"));
    const config = this._initializationConfig;
    const context = this.context;
    const width = this._width,
      height = this._height,
      scale = this.resolutionScale;
    const ao = this._ambientOcclusionSettings,
      ssr = this._screenSpaceReflectionsSettings,
      gi = this._globalIlluminationSettings;
    const scenes = (this._recoveryScenes ??= [...this._publications.keys()]);
    if (!this.recoveryContentRetains.length) {
      for (const publication of this._publications.values()) {
        this.recoveryContentRetains.push(publication.retainContent());
      }
    }
    this._recoveryAttempts++;
    for (const view of this.ownedViews) {
      if (!("getContext" in view.target) && !("getCurrentTexture" in view.target)) {
        this.staleTargets.set(view, view.target);
      }
    }
    this.shutdown();
    this.deviceEpoch++;
    this._destroyed = false;
    this._deviceLost = false;
    this._instrumentation = new RendererInstrumentation(config.devtoolsBudget);
    this._devtoolsPort = null;
    this._defaultViewState.historyRuntime = null;
    this._defaultViewState.temporalPolicy = null;
    this._defaultViewState.reflectionColorKey = null;
    this._defaultViewState.aoKey = null;
    this._defaultViewState.authoredCamera = null;
    this._defaultViewState.reflectionReady = null;
    this._defaultViewState.reflectionRetirement = null;
    this._defaultViewState.reflectionError = undefined;
    this.texturePreparationAbort = new AbortController();
    this.imagePreparationTail = Promise.resolve();
    this._publicationTail = Promise.resolve();
    this._publicationEncoding = null;
    this._preparingScenes.clear();
    this._recoveryPromise = (async () => {
      try {
        await this.initialize({ ...options, context, config, vsmResourceBudget: this._vsmRequest });
        this.setAmbientOcclusionSettings(ao);
        this.setScreenSpaceReflectionsSettings(ssr);
        this.setGlobalIlluminationSettings(gi);
        this.resize(width, height);
        this.setResolutionScale(scale);
        for (const scene of scenes) {
          if (!scene.disposed)
            await this.prepareScene(scene, false, false);
        }
        if (this._explicitlyDestroyed) throw new Error("Renderer was destroyed during recovery");
        this._recoveryScenes = null;
        for (const release of this.recoveryContentRetains.splice(0)) release();
        return this;
      } catch (error) {
        this.shutdown();
        throw error;
      } finally {
        this._recoveryPromise = null;
      }
    })();
    return this._recoveryPromise;
  }
}
