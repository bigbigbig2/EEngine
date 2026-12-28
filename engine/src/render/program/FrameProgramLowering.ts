import {
  SECONDARY_SAMPLE_QUALIFICATION,
  secondaryDirectEnvironmentDemand,
  type SecondaryEnvironmentSource,
  type SecondaryTransportInput,type SecondaryVisibleLightingInput
} from "../gi/SecondaryTransport.js";
import { REFL_WORLD_WORK_COUNT_OFFSET } from "../reflections/SssrAbi.js";
import {
  qualifyLocalDirect,
  qualifyNativeOit,
  qualifyCounterZero,
  readQualifiedCounterSlices
} from "./StartupGeometryQualification.js";
import type { NativeTransparency } from "../surface/NativeTransparency.js";
import { captureAmortizationOff, captureSceneFieldCandidate } from "../../devtools/CaptureOverrides.js";
import { abortCaptureTaps, commitCaptureTaps, recordCaptureTap } from "../../devtools/CaptureTaps.js";
import type { OctahedralImpostorPass } from "../foliage/OctahedralImpostorPass.js";
import type { GroundCoverPass } from "../foliage/GroundCoverPass.js";
import type { SunShadowPass } from "../lighting/SunShadowPass.js";
import {
  NATIVE_SHARED_SHADOW_PARAMS_BINDING,
  NATIVE_SHARED_SHADOW_VOLUME_BINDING
} from "../../shaders/lighting/shared_shadow_volume.js";
import { NATIVE_AMBIENT_FILL_BINDING } from "../../gpu/FinalPixelAbi.js";
import { VIEW_GEOMETRY_DISPATCH_OFFSETS } from "../../gpu/ViewGeometryAbi.js";
import { microVisAttrChunkCapacityForExtent } from "../../shaders/native/micro_vis_attr.js";
import {
  LOCAL_EXPOSURE_LOG_MIN,
  LOCAL_EXPOSURE_LOG_SPAN,
  type LocalExposurePass
} from "../post/LocalExposurePass.js";
import type { DiaphragmDofPass } from "../post/DiaphragmDofPass.js";
import type { MotionBlurPass } from "../post/MotionBlurPass.js";
import type { DirectionalLight } from "../../light/DirectionalLight.js";
import { nativeSurfaceDebugMode, isNativeSurfaceOverlay } from "../../debug/NativeSurfaceDebug.js";
import { cloudEntries } from "../environment/CloudResources.js";
import { PHYSICAL_LIGHTING_DIAGNOSTICS, physicalGroundSunIrradiance } from "../environment/PhysicalEnvironmentState.js";
import { lightingTermsCaptureArmed } from "../../devtools/LightingTermsCapture.js";
import { AO_PROFILES } from "../ao/AmbientOcclusionSettings.js";
import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import { isSssrProfile } from "../reflections/SssrAbi.js";
import {boundSecondaryReceivers,boundPrimaryReflectionReceivers,boundGlassReceiverPixels} from "../reflections/SecondaryReceiverBound.js";
import { screenSpaceReflectionRate, screenSpaceReflectionsMaxAlpha } from "../reflections/ScreenSpaceReflectionsSettings.js";
import {
  isSssrDebug,
  sssrDiagnosticMode,
  sssrSignalCaptureMode,
  type SssrDebug
} from "../reflections/SssrDebug.js";
import { VSM_FILTER_NOISE_PHASES } from "../../gpu/GpuVsmFilterAbi.js";
import { nativeWinnerGeometry } from "../ResidentWinnerGeometry.js";
import { transparentDemandContext } from "../ViewGeometryExecution.js";
import { nativeSurfacePhysicalSunEntries } from "../../shaders/native/native_surface_lighting.js";
import { selectLocalLightRouting } from "../../shaders/lighting/megalights_v2.js";
import { FrameGraph, FrameGraphBindingLayout, type CompiledFrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import {nativeSceneDirectGraphBinding} from "./NativeSceneDirectGraph.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { fsr3JitterPhaseCount } from "../TemporalJitterController.js";
import type {
  VisibilityFeature,
  PackedVisibilityOutputs,
  PackedVisibilityScheme2BContext
} from "../features/VisibilityFeature.js";
import type { SurfacePresentPass } from "../surface/SurfacePresentPass.js";
import type { NativeSurface, NativeSurfaceFrame, NativeSurfaceDeferredResolveInput } from "../surface/NativeSurface.js";
import type { RenderDebugViewPass } from "../passes/RenderDebugViewPass.js";
import type { RenderDebugViewResources } from "../passes/RenderDebugViewPass.js";
import { RenderDebugView as RenderDebugViewValue } from "../../debug/RenderDebugView.js";
import type { NativeTemporalSeed } from "../temporal/NativeTemporalSeed.js";
import type { GpuRadiometryPass } from "../temporal/GpuRadiometryPass.js";
import type { BloomPass } from "../passes/BloomPass.js";
import type { LocalLightWorkGenerator } from "../lighting/LocalLightWorkGenerator.js";
import type { VisibilityCounterPass } from "../passes/VisibilityCounterPass.js";
import type { EnvironmentResolvePass } from "../passes/EnvironmentResolvePass.js";
import { vbaoNoiseIndex, type InlineVbaoParamsInput } from "../../shaders/ao/inline_vbao.js";
import type { VsmDepthBoundsPass } from "../vsm/VsmDepthBoundsPass.js";
import type { VsmReceiverDemandPass } from "../vsm/VsmReceiverDemandPass.js";
import type { VsmAllocatePagesPass } from "../vsm/VsmAllocatePagesPass.js";
import type { VsmAtlasRasterPass } from "../vsm/VsmAtlasRasterPass.js";
import type { VsmInvalidationPass } from "../vsm/VsmInvalidationPass.js";
import type { VsmAllocationFrame } from "../vsm/VsmResidency.js";
import type { EmptyFrameBindings, FrameProgramBindings, SceneFrameBindings } from "./FrameProgramBindings.js";
import {
  frameHasOit,
  frameHasRefractiveCaustics,
  frameHasRefractiveTransmission,
  frameHasSeparateTranslucency,
  frameTemporalPolicy,
  frameUsesDeferredGBuffer,
  frameUsesInlineTemporalClassification,
  type FrameProgram,
  type FrameProduct
} from "./FrameProgram.js";
import { counterByteOffset } from "../../debug/GpuFrameCounters.js";

// The actual sky-disc source size is shared by primary visibility and the
// current world incident product. Do not infer a second angular radius.
function sceneSunTanAngularRadius(frame:SceneFrameBindings):number{
 const lightSize=frame.vsmFrame?.settings?.lightSize??1.0;
 return Math.max(.0005,lightSize*.00465);
}
function secondaryEnvironmentFor(frame:SceneFrameBindings,source:SecondaryEnvironmentSource):Pick<SecondaryTransportInput,"physical"|"authoredEnvironment"|"environmentSource"|"directEnvironment">{
 const pe=frame.view.environment.scene.physical_environment;
 const directEnvironment=secondaryDirectEnvironmentDemand(source,pe.solarEnabled,pe.sunIrradiance);
 return {environmentSource:source,directEnvironment,physical:directEnvironment||frame.fog?.enabled===true?frame.environment??null:null,
   authoredEnvironment:source==="authored"?frame.view.environment.lights.authoredIbl.views.radiance:null};
}
export type FrameProgramOwners = Readonly<{
  diagnosticLayoutKey?: string;
  visibilityCounter?: VisibilityCounterPass;
  visibilityDiagnostics?: boolean;
  sssrDebug: SssrDebug;
  visibility: VisibilityFeature;
  temporalSeed: NativeTemporalSeed;
  surface: NativeSurface;
  impostors?: OctahedralImpostorPass;
  groundCover?: GroundCoverPass;
  sunShadow?: SunShadowPass;
  transparency: NativeTransparency;
  radiometry: GpuRadiometryPass;
  depthOfField?: DiaphragmDofPass;
  motionBlur?: MotionBlurPass;
  localExposure?: LocalExposurePass;
  bloom: BloomPass;
  present: SurfacePresentPass;
  debug: RenderDebugViewPass;
  environmentResolve: EnvironmentResolvePass;
  localLightWork: LocalLightWorkGenerator;
  vsmDepthBounds: VsmDepthBoundsPass;
  vsmReceiverDemand: VsmReceiverDemandPass;
  vsmAllocatePages: VsmAllocatePagesPass;
  vsmAtlasRaster: VsmAtlasRasterPass;
  vsmInvalidation: VsmInvalidationPass;
}>;

type SceneBind = <T extends object>(name: string, resolve: (bindings: SceneFrameBindings) => T) => T;

function assertTextureProduct(
  plan: FrameProgram,
  graph: FrameGraph,
  product: FrameProduct,
  resource: ResourceId
): void {
  const fact = plan.facts.find((entry) => entry.product === product);
  if (!fact) throw new Error(`Frame Program has no demand for ${product}`);
  const descriptor = graph.getDescriptor(resource);
  if (descriptor?.kind !== "transient_texture") return; // Imported descriptors are checked against frame bindings.
  if (
    fact.extent === null ||
    descriptor.width !== fact.extent[0] ||
    descriptor.height !== fact.extent[1] ||
    descriptor.format !== fact.format ||
    (descriptor.domain !== undefined && descriptor.domain !== fact.domain)
  ) {
    throw new Error(`Frame Program ${product} descriptor does not match its semantic fact`);
  }
}

/** Lower the semantic plan to the one existing FrameGraph execution path. */
export function lowerFrameProgram(
  plan: FrameProgram,
  initial: FrameProgramBindings,
  owners?: FrameProgramOwners
): CompiledFrameGraph {
  if (plan.request.kind !== initial.kind) throw new Error("Frame Program and frame bindings disagree");
  if (initial.kind === "empty") return compileEmptyGraph(plan, initial);
  if (!owners) throw new Error("Scene Frame Program requires production owners");
  return compileSceneGraph(plan, initial, owners);
}

function compileEmptyGraph(plan: FrameProgram, initial: EmptyFrameBindings): CompiledFrameGraph {
  const layout = new FrameGraphBindingLayout<EmptyFrameBindings>();
  const graph = new FrameGraph("Renderer/empty-frame");
  graph.programKey = plan.key;
  const swapchain = graph.import_resource(
    "swapchain",
    { kind: "imported", label: "swapchain" },
    layout.slot("swapchain", initial, (bindings) => bindings.swapchain)
  );
  const clear = graph.withStage("clear-present", "Renderer", () =>
    graph.add("Renderer/empty present", {}, (_data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const pass = beginNativeRenderPass(command.gpu_encoder, 182, {
        colorAttachments: [
          {
            view: resolveTextureView(resources.get(swapchain)),
            loadOp: "clear",
            storeOp: "store",
            clearValue: { r: 0.025, g: 0.035, b: 0.05, a: 1 }
          }
        ]
      });
      pass.end();
    })
  );
  clear.write(swapchain);
  return graph.compile();
}

function compileSceneGraph(
  plan: FrameProgram,
  initial: SceneFrameBindings,
  owners: FrameProgramOwners
): CompiledFrameGraph {
  if (plan.request.kind !== "scene") throw new Error("Scene graph requires a scene Frame Program");
  const request = plan.request;
  const temporalFilterEnabled = frameTemporalPolicy(request) !== "bypass";
  for (const stage of ["visibility", "surface", "present"] as const) {
    if (!plan.stages.includes(stage)) throw new Error(`Scene Frame Program is missing ${stage}`);
  }
  const layout = new FrameGraphBindingLayout<SceneFrameBindings>();
  const bind = <T extends object>(name: string, resolve: (bindings: SceneFrameBindings) => T): T =>
    layout.slot(name, initial, resolve);
  const graph = new FrameGraph("Renderer/visibility-frame");
  graph.programKey = plan.key;
  graph.diagnosticLayoutKey = owners.diagnosticLayoutKey ?? "none";
  const bindSeed = <T extends object>(name: string, resolve: (runtime: NativeTemporalSeed) => T): T =>
    bind(`native-temporal/${name}`, (bindings) => resolve(bindings.temporalSeed));
  const seedProducts = owners.temporalSeed.importProducts(graph, bindSeed);
  const seedView = graph.import_resource(
    "Temporal/shared Seed view",
    { kind: "imported" },
    bindSeed("view-buffer", (owner) => owner.frame.viewBuffer)
  );
  const usesDeferred = frameUsesDeferredGBuffer(request);
  const reflectionsActive = usesDeferred && isSssrProfile(request.reflectionProfile);
  const needsFrameLobes = (frame: SceneFrameBindings, hasCoat: boolean, hasIndependent = false): boolean => {
    // Independent source publishes its true alternate normal at first winner, before closure spill waves.
    if (reflectionsActive || hasIndependent) return true;
    if (!hasCoat) return false;
    const lights = frame.view.environment.lights;
    return request.aoProfile !== "off" || request.globalIllumination !== undefined ||
      selectLocalLightRouting({
        localLightCount: lights.activeLocalLightIds.length,
        hasDirectionalLights: lights.directionalLights.count > 0,
        hasShadowedRectAreaLights: lights.hasShadowedRectAreaLights,
        hasLocalShadows: Boolean(frame.localVsm?.active),
        hasAuthoredSourceRadiometry: lights.hasAuthoredSourceRadiometry,
        hasShadowedSpotCoverageRisk: lights.hasArmedShadowedSpotSources
      }) === "megaLightsV2";
  };
  const nativeFrame = bind("native-surface-frame", (bindings) => ({ bindings }));
  const vtResources: ResourceId[] = [];
  let vtFeedback: ResourceId | undefined;
  if (request.virtualTextureBanks) {
    const upload = graph.withStage("surface", "VirtualTexture", () =>
      graph.add("VT/payload and atomic page publication", nativeFrame, (data, _resources, context) => {
        data.bindings.virtualTextures!.encodeUploads(context.encoder as GPUCommandContext);
      })
    );
    for (let index = 0; index < request.virtualTextureBanks; index++) {
      const resource = graph.import_resource(
        `VT/physical ${index}`,
        { kind: "imported" },
        bind(`vt-physical-${index}`, (bindings) => bindings.virtualTextures!.resources[index]!)
      );
      vtResources.push(upload.write(resource));
    }
    vtFeedback = upload.write(
      graph.import_resource(
        "VT/feedback",
        { kind: "imported" },
        bind("vt-feedback", (bindings) => bindings.virtualTextures!.frameFeedback)
      )
    );
  }
  const physicalEnvironmentSun = !request.physicalEnvironment
    ? undefined
    : graph.import_resource(
        "physical-environment-sun",
        { kind: "imported", label: "Physical Environment Sun" },
        bind("physical-environment-sun", (bindings) => bindings.environment!.parameters)
      );
  let deferredGbufToken: ResourceId | undefined = usesDeferred
    ? graph.import_resource(
        "NativeSurface/deferred G-Buffer",
        { kind: "imported", domain: "internal-full" },
        bind("native-deferred-gbuf", () => owners.surface)
      )
    : undefined;
  let precipitationOcclusionDepth: ResourceId | undefined;
  let precipitationOcclusionPacked: ResourceId | undefined;
  let surfaceWeatherUniform: ResourceId | undefined;
  const addPrecipitationOcclusion = request.precipitationOcclusion
    ? (frameInstancesId: ResourceId, cameraBufferId: ResourceId) => {
        const importedOcclusionDepth = graph.import_resource(
          "Precipitation/OcclusionDepth",
          { kind: "imported" },
          bind("precipitation-occlusion-depth", (bindings) => bindings.precipitationOcclusion!.depthTexture)
        );
        const importedOcclusionPacked = graph.import_resource(
          "Precipitation/OcclusionPacked",
          { kind: "imported" },
          bind("precipitation-occlusion-packed", (bindings) => bindings.precipitationOcclusion!.packedDepthBuffer)
        );
        const importedSurfaceWeather = graph.import_resource(
          "SurfaceWeather/Uniform",
          { kind: "imported" },
          bind("surface-weather-uniform", (bindings) => bindings.precipitationOcclusion!.surfaceWeatherBuffer)
        );
        const occlusionNode = graph.withStage("precipitation-occlusion", "PrecipitationOcclusion", () =>
          graph.add(
            "Precipitation/top-down occlusion depth",
            bind("precipitation-occlusion-frame", (bindings) => ({ bindings })),
            (data, _resources, context) => {
              const f = data.bindings;
              if (!f.precipitationOcclusion || !f.precipitationOcclusionOwner) {
                return;
              }
              f.precipitationOcclusionOwner.encode(
                context.encoder as GPUCommandContext,
                f.precipitationOcclusion
              );
            }
          )
        );
        occlusionNode.read(frameInstancesId);
        occlusionNode.read(cameraBufferId);
        precipitationOcclusionDepth = occlusionNode.write(importedOcclusionDepth);
        precipitationOcclusionPacked = occlusionNode.write(importedOcclusionPacked);
        surfaceWeatherUniform = occlusionNode.write(importedSurfaceWeather);
        occlusionNode.make_side_effect();
        return { surfaceWeatherUniform, precipitationOcclusionPacked };
      }
    : undefined;
  const scheme2bEnabledFor = (frame: SceneFrameBindings): boolean =>
    usesDeferred &&
    frame.job.prepared.execution.hasScheme2BMrtRoutes &&
    frame.job.prepared.execution.graphics.diagnosticExperiment.disableScheme2B !== true;
  // Amortize 1/8 HW VT feedback & fold_hw_feedback to 1/4-rate in steady static views
  // (still 6x faster than VirtualTextureResidency's 24-frame LRU holdWindow); run at full
  // 60 Hz during warmup, camera motion, scene/instance changes, or while any VT page is pending.
  let hwVtLastFrame = -1;
  let hwVtLastActive = false;
  let hwVtLastSceneRev = -1;
  let hwVtLastInstRev = -1;
  let hwVtLastViewProj: Float64Array | null = null;
  const shouldRunHwVtFeedbackFor = (frame: SceneFrameBindings): boolean => {
    if (
      !scheme2bEnabledFor(frame) ||
      frame.virtualTextures?.frameFeedback === undefined ||
      !frame.job.prepared.execution.hasVtFeedbackRoutes
    ) {
      return false;
    }
    if (hwVtLastFrame === frame.frameIndex) {
      return hwVtLastActive;
    }
    const mat = frame.job.worldToClipMatrix;
    let moved = !mat || hwVtLastViewProj === null;
    if (!moved && mat && hwVtLastViewProj) {
      for (let i = 0; i < 16; i++) {
        if (mat[i] !== hwVtLastViewProj[i]) {
          moved = true;
          break;
        }
      }
    }
    if (mat) {
      if (!hwVtLastViewProj) {
        hwVtLastViewProj = new Float64Array(16);
      }
      for (let i = 0; i < 16; i++) {
        hwVtLastViewProj[i] = mat[i] ?? 0;
      }
    }
    const changed =
      moved ||
      frame.sceneRevision !== hwVtLastSceneRev ||
      frame.instanceRevision !== hwVtLastInstRev;
    hwVtLastSceneRev = frame.sceneRevision;
    hwVtLastInstRev = frame.instanceRevision;
    const vtState = frame.virtualTextures.state();
    const active =
      changed ||
      frame.frameIndex < 32 ||
      !vtState.complete ||
      vtState.pending > 0 ||
      (frame.frameIndex & 3) === 0 ||
      captureAmortizationOff("vt.feedback-rate");
    hwVtLastFrame = frame.frameIndex;
    hwVtLastActive = active;
    return active;
  };
  const resolveTsrMipBias = (frame: SceneFrameBindings): number => {
    if (captureAmortizationOff("t2.mip-bias-zero")) {
      return 0;
    }
    const baseBias =
      request.internalWidth >= request.outputWidth ? 0 : Math.log2(request.internalWidth / request.outputWidth);
    if (frameTemporalPolicy(request) === "bypass") {
      return baseBias;
    }
    const phaseCount = fsr3JitterPhaseCount(request.internalWidth, request.outputWidth);
    const converged = Math.min(1, Math.max(0, frame.nativeTaa.preparedFrameIndex / Math.max(1, phaseCount)));
    // M6 §2.3: physical steady MIP bias `log2(s) - 0.25` paired with per-pixel `d_safe` de-occlusion gating
    // and M1 Specular AA (replaces overly aggressive `-0.75` bias that caused fine mortar/normal shimmer).
    return baseBias - 0.25 * converged;
  };
  const makeScheme2BContext = (
    currentDeferredGbuf: ResourceId | undefined,
    currentVtFeedback: ResourceId | undefined,
    weatherIds?: { surfaceWeatherUniform?: ResourceId; precipitationOcclusionPacked?: ResourceId }
  ): PackedVisibilityScheme2BContext | undefined =>
    !usesDeferred
      ? undefined
      : {
          resolveBegin: () => {
            const frame = nativeFrame.bindings;
            return {
              enable: scheme2bEnabledFor(frame),
              mipBias: resolveTsrMipBias(frame),
              frameIndex: frame.frameIndex,
              lightingMode:
                PHYSICAL_LIGHTING_DIAGNOSTICS[
                  frame.view.environment.scene.physical_environment.lightingDiagnostic ?? "all"
                ],
              temporalActive: frameTemporalPolicy(request) !== "bypass"
            };
          },
          resolveDraw: (resources, recovery, vtFeedbackTarget) => {
            const frame = nativeFrame.bindings;
            if (!scheme2bEnabledFor(frame)) return undefined;
            const material = frame.runtime.nativeMaterials!;
            const hasExt = material.hasDeferredExtended;
            const hasSlab2 = material.hasDeferredSlab2;
            const acquired = owners.surface.acquireDeferredMrt(
              request.internalWidth,
              request.internalHeight,
              hasExt,
              frame.frameIndex,
              hasSlab2,
              needsFrameLobes(frame, material.hasDeferredCoat, material.hasDeferredIndependent),
              { hasEon: material.hasDeferredEon, hasSlab1: material.hasDeferredSlab1,hasF90Tail:material.hasDeferredF90Tail,reflectionF90:material.hasReflectionF90Lobes }
            );
            const [neutralWeatherUniform, neutralWeatherOcc] =
              owners.surface.neutralSurfaceWeatherGpuBuffers;
            const swId = weatherIds?.surfaceWeatherUniform ?? surfaceWeatherUniform;
            const poId = weatherIds?.precipitationOcclusionPacked ?? precipitationOcclusionPacked;
            return {
              mrt: acquired.mrt,
              initializeReflectionLobes: (encoder: GPUCommandEncoder) => owners.surface.initializeReflectionLobes(encoder, acquired.mrt),
              clearRt2: !recovery && acquired.needsRt2Clear,
              onRt2Cleared: !recovery
                ? () => owners.surface.markDeferredRt2ClearedByScheme2B(frame.frameIndex)
                : undefined,
              onClosureCleared: !recovery
                ? () => owners.surface.markDeferredClosureClearedByScheme2B(frame.frameIndex)
                : undefined,
              vtFeedbackTarget: shouldRunHwVtFeedbackFor(frame) ? vtFeedbackTarget : undefined,
              surfaceWeatherUniform:
                swId !== undefined ? (resources.get(swId) as GPUBuffer) : undefined,
              precipitationOcclusionPacked:
                poId !== undefined ? (resources.get(poId) as GPUBuffer) : undefined,
              canopyVolumeBuffer: frame.view.impostorAtlas.canopyVolumeBuffer,
              physicalSunBuffer:
                physicalEnvironmentSun !== undefined
                  ? (resources.get(physicalEnvironmentSun) as GPUBuffer)
                  : (frame.environment?.parameters ?? null),
              neutralSurfaceWeatherUniform: neutralWeatherUniform,
              neutralSurfaceWeatherOcclusion: neutralWeatherOcc,
              neutralCanopyVolume: owners.surface.neutralCanopyVolumeGpuBuffer
            };
          },
          vtResources,
          vtFeedback: currentVtFeedback,
          surfaceWeatherUniform: weatherIds?.surfaceWeatherUniform ?? surfaceWeatherUniform,
          precipitationOcclusionPacked:
            weatherIds?.precipitationOcclusionPacked ?? precipitationOcclusionPacked,
          physicalEnvironmentSun,
          deferredGbuf: currentDeferredGbuf
        };
  const { result, cameraBuffer, builtHzb, windField } = lowerVisibility(
    plan,
    graph,
    bind,
    owners,
    {
      instanceId: seedProducts.identity,
      instanceRevs: seedProducts.instanceRevs,
      dynamicVelocity: seedProducts.seed,
      temporalView: seedView
    },
    {
      makeScheme2BContext,
      deferredGbuf: deferredGbufToken,
      vtFeedback,
      addPrecipitationOcclusion
    }
  );
  if (result.deferredGbuf !== undefined) {
    deferredGbufToken = result.deferredGbuf;
  }
  if (result.vtFeedback !== undefined) {
    vtFeedback = result.vtFeedback;
  }
  const hwVtFeedbackIds = result.vtFeedbackIds;
  const hwVtFeedbackW = Math.max(1, Math.ceil(request.internalWidth / 8));
  const hwVtFeedbackH = Math.max(1, Math.ceil(request.internalHeight / 8));
  const fogParamsResource: ResourceId | undefined = request.fog
    ? graph.import_resource(
        "Fog/parameters",
        { kind: "imported" },
        bind("fog-parameters", (b) => b.fog!.parametersBuffer)
      )
    : undefined;
  const fogVolumesResource: ResourceId | undefined = request.fog
    ? graph.import_resource(
        "Fog/local volumes",
        { kind: "imported" },
        bind("fog-volumes", (b) => b.fog!.volumesBuffer)
      )
    : undefined;
  let fogIntegratedResource: ResourceId | undefined = request.fog
    ? graph.import_resource(
        "Fog/integrated volume",
        { kind: "imported" },
        bind("fog-integrated", (b) => b.fog!.integratedView)
      )
    : undefined;
  let fogRgbIntegrated:ResourceId|undefined=request.fogRgbExtinction?graph.import_resource("Fog/current RGB integrated transmittance",{kind:"imported"},bind("fog-rgb-integrated",b=>b.fog!.integratedTransmittanceView!)):undefined;
  let fogRgbExtinction:ResourceId|undefined=request.fogRgbExtinction?graph.import_resource("Fog/current RGB extinction",{kind:"imported"},bind("fog-rgb-extinction",b=>b.fog!.scatterExtinctionView!)):undefined;
  let fogDirectionalIncident:ResourceId|undefined=request.fogDirectionalIncident?graph.import_resource("Fog/current phase-free directional incident",{kind:"imported"},bind("fog-directional-incident",b=>b.fog!.incidentBuffer!)):undefined;
  let cloudProducts:
    | {
        luminance: ResourceId;
        transmission: ResourceId;
        parameters: ResourceId;
      }
    | undefined;
  if (owners.visibilityDiagnostics) {
    const counter = owners.visibilityCounter;
    if (!counter) throw new Error("Visibility diagnostic reducer owner is unavailable");
    const visibilityCounters = graph.import_resource(
      "DevTools/visibility counters",
      { kind: "imported", label: "Visibility diagnostics ABI" },
      bind("visibility-counter-buffer", (bindings) => {
        const buffer = bindings.diagnosticsCounterBuffer;
        if (!buffer) throw new Error("Visibility diagnostics buffer is not bound");
        return buffer;
      })
    );
    graph.withStage(
      "visibility",
      "VisibilityCounterPass",
      () =>
        counter.addToGraph(
          graph,
          { width: request.internalWidth, height: request.internalHeight },
          { visibility: result.frame.visibilityKey, counters: visibilityCounters }
        ),
      "instrumentation"
    );
  }
  if (initial.runtime.nativeMaterials === null) {
    throw new Error("Native material publication is missing");
  }
  assertTextureProduct(plan, graph, "visibility", result.frame.visibilityKey);
  let seed = result.frame.dynamicVelocity!;
  let reactive = seedProducts.response;
  let identity = result.frame.instanceId!;
  const instanceRevs = result.frame.instanceRevs!;
  const tileFrame = bind("native-execution-tiles-frame", (bindings) => ({ bindings }));
  const tileTexture = (resource: unknown): GPUTexture => {
    const texture = resource as GPUTexture & { gpu_texture?: GPUTexture };
    return texture.gpu_texture ?? texture;
  };
  const prepareExecutionTiles = (data: { bindings: SceneFrameBindings }, resources: { get(id: ResourceId): unknown }) => {
    const frame = data.bindings;
    const scheme2bActive = scheme2bEnabledFor(frame);
    const nativeMaterials = frame.runtime.nativeMaterials!;
    const hasMicroVis = nativeMaterials.routes.some(
      (route) => nativeMaterials.publication.descriptor(route.programIndex).microVisAttr === true
    );
    const microAttrChunkCapacity = hasMicroVis
      ? microVisAttrChunkCapacityForExtent(request.internalWidth, request.internalHeight)
      : 0;
    owners.surface.tiles.prepareNow({
      width: request.internalWidth,
      height: request.internalHeight,
      publication: nativeMaterials.publication,
      visibility: tileTexture(resources.get(result.frame.visibilityKey)),
      completion: frame.job.prepared.execution.refs,
      instances: frame.job.prepared.execution.instances,
      generation: 1,
      generationSource: frame.job.prepared.execution.refs,
      microDispatch: scheme2bActive
        ? {
            buffer: frame.job.prepared.execution.microDispatchArgs,
            tilesOffset: VIEW_GEOMETRY_DISPATCH_OFFSETS.microTiles,
            denseOffset: VIEW_GEOMETRY_DISPATCH_OFFSETS.microDense
          }
        : undefined,
      forceCompact: hasMicroVis,
      microAttrChunkCapacity
    });
  };
  const executionTilesImported = graph.import_resource(
    "NativeExecutionTiles/bins",
    { kind: "imported" },
    bind("native-execution-tiles-owner", () => owners.surface.tiles)
  );
  const executionTiles = graph.withStage("visibility", "NativeExecutionBins", () =>
    graph.add("NativeExecutionTiles/classify and publish", tileFrame, (data, resources, context) => {
      prepareExecutionTiles(data, resources);
      owners.surface.tiles.encode((context.encoder as GPUCommandContext).gpu_encoder);
    })
  );
  executionTiles.read(result.frame.visibilityKey);
  executionTiles.read(result.frame.meshletWork.records);
  executionTiles.read(result.frame.frameInstances);
  const executionTilesReady = executionTiles.write(executionTilesImported);
  const instances = graph.import_resource(
    "scene-instances",
    { kind: "imported", label: "published instance records" },
    bind("scene-instances", (bindings) => bindings.job.scene.instances)
  );
  let frameInstancesAfterShadow = result.frame.frameInstances;
  const transparentGeometryResources = request.hasTransparency
    ? [
        "completion",
        "instances",
        "residentClusters",
        ...Array.from({ length: request.virtualBankCount }, (_, i) => `bank${i}`)
      ].map((name, index) =>
        index === 1
          ? result.frame.frameInstances
          : graph.import_resource(
              `Transparency/receiver ${name}`,
              { kind: "imported" },
              bind(`transparent-receiver-${name}`, (bindings) => {
                const execution = bindings.job.prepared.execution.transparent!;
                return index === 0
                  ? execution.refs
                  : index === 2
                    ? execution.resident
                    : bindings.runtime.virtualGeometry!.banks[index - 3]!;
              })
            )
      )
    : [];
  const lightingFrame = initial.finalPixelLighting;
  let finalLighting: ResourceId | undefined =
    lightingFrame === null
      ? undefined
      : graph.import_resource(
          "Final Pixel/lighting directory",
          { kind: "imported" },
          bind("final-lighting-directory", (bindings) => bindings.finalPixelLighting!.buffer)
        );
  const lightingRanges =
    lightingFrame === null
      ? undefined
      : graph.import_resource(
          "Final Pixel/lighting ranges",
          { kind: "imported" },
          bind("final-lighting-ranges", (bindings) => bindings.finalPixelLighting!.ranges)
        );
  let vsmOwnerBinding: NonNullable<SceneFrameBindings["vsm"]> | null = null;
  let vsmFrameBinding: NonNullable<SceneFrameBindings["vsmFrame"]> | null = null;
  let vsmAllocation: VsmAllocationFrame | null = null;
  let vsmRequested: ResourceId | null = null;
  let vsmAtlasDepth: ResourceId | null = null;
  let vsmSamplingConstants: ResourceId | null = null;
  let vsmDepthRange: ResourceId | null = null;
  let vsmContentVersion: ResourceId | null = null;
  if (plan.products.includes("shadow-demand")) {
    if (initial.vsm === null || initial.vsmFrame === null) {
      throw new Error("Frame Program VSM demand requires persistent resources and clipmap constants");
    }
    const vsmOwner = bind("vsm-owner", (bindings) => {
      if (bindings.vsm === null) throw new Error("Frame Program VSM owner publication is missing");
      return bindings.vsm;
    });
    const vsmFrame = bind("vsm-frame", (bindings) => {
      if (bindings.vsmFrame === null) throw new Error("Frame Program VSM clipmap publication is missing");
      return bindings.vsmFrame;
    });
    vsmOwnerBinding = vsmOwner;
    vsmFrameBinding = vsmFrame;
    const contentVersion = graph.withStage("vsm", "vsmInvalidation", () =>
      owners.vsmInvalidation.addToGraph(
        graph,
        bind("vsm-invalidation-job", (bindings) => ({
          resources: vsmOwner,
          state: bindings.vsmGeneration,
          frame: vsmFrame,
          firstView: bindings.vsmFirstView
        }))
      )
    );
    if (contentVersion === null) {
      throw new Error("Enabled VSM requires invalidation publication");
    }
    const activeSlots = graph.import_resource(
      "VSM/world active instance slots",
      { kind: "imported" },
      bind("vsm-active-instance-slots", (bindings) => bindings.runtime.activeSlots)
    );
    const casterInvalidation = graph.withStage("vsm", "vsmDepthBounds", () =>
      owners.vsmDepthBounds.addToGraph(
        graph,
        bind("vsm-depth-range-job", (bindings) => ({
          resources: vsmOwner,
          frame: vsmFrame,
          state: bindings.vsmGeneration,
          instances,
          activeSlots,
          instanceCount: bindings.runtime.instanceCount,
          firstView: bindings.vsmFirstView,
          deferReceiverDepth: !request.fog && !request.hasTransparency && !bindings.vsmAccumulateViews &&
            (request.debugView === undefined || request.debugView === RenderDebugViewValue.None),
          contentVersion,
          wpo: bindings.vsmWpo
        }))
      )
    );
    const depthRange = casterInvalidation.depthRange;
    vsmDepthRange = depthRange;
    const demand = graph.withStage("vsm", "vsmReceiverDemand", () =>
      owners.vsmReceiverDemand.addToGraph(
        graph,
        bind("vsm-receiver-job", (bindings) => ({
          viewIdentity: bindings.view,
          viewState:
            bindings.vsmAccumulateViews ||
            bindings.runtime.nativeMaterials?.viewDependentCoverage
              ? undefined
              : [
                  ...bindings.camera.viewMatrix,
                  bindings.camera.fovRadians,
                  bindings.camera.aspect,
                  bindings.camera.near,
                  bindings.camera.far,
                  bindings.sceneRevision,
                  bindings.instanceRevision,
                  bindings.vsmGeneration.generation,
                  bindings.vsmGeneration.projectionEpoch,
                  bindings.view.environment.scene.renderSourceRevision,
                  bindings.runtime.shadingPublication.revision,
                  bindings.runtime.materialPublicationRevision,
                  bindings.job.sseThreshold,
                  request.fog ? bindings.view.environment.scene.volumetrics.snapshot().revision : -1,
                  request.hasTransparency ? 1 : 0,
                  ...bindings.camera.projectionMatrix,
                  ...vsmFrame.lightView,
                  ...vsmFrame.clipOriginExtent.flat(),
                  vsmFrame.settings?.filterMode === "point"
                    ? 0
                    : vsmFrame.settings?.filterMode === "soft-pcss"
                      ? 2
                      : 1,
                  vsmFrame.settings?.lightSize ?? 1,
                  vsmFrame.settings?.clipSelectionBias ?? 1,
                  vsmFrame.settings?.clipTransitionRatio ?? 0.16,
                  vsmFrame.settings?.filterRadiusTexels ?? 1.5,
                  result.frame.domain.width,
                  result.frame.domain.height
                ],
          viewPhase: [
            ...bindings.view.gpu_camera_state.viewProjectionMatrix,
            bindings.runtime.nativeMaterials?.publication.rasterClasses.some((route) => route.hashed) &&
            temporalFilterEnabled
              ? bindings.nativeTaa.preparedFrameIndex % 16
              : 0
          ],
          media:
            request.fog && fogParamsResource !== undefined && fogVolumesResource !== undefined
              ? { parameters: fogParamsResource, volumes: fogVolumesResource }
              : undefined,
          transparentExecution: request.hasTransparency
            ? bindings.job.prepared.execution.transparent!
            : undefined,
          transparentCapacity: request.hasTransparency
            ? bindings.job.prepared.execution.transparent!.capacity.refs
            : undefined,
          transparentGeometry: request.hasTransparency
            ? nativeWinnerGeometry(
                bindings.job.prepared.execution.transparent ?? bindings.job.prepared.execution,
                bindings.runtime
              )
            : undefined,
          transparentResources: transparentGeometryResources,
          width: result.frame.domain.width,
          height: result.frame.domain.height,
          camera: cameraBuffer,
          depth: result.frame.depth,
          instanceId: identity,
          instances,
          frameInstances: result.frame.frameInstances,
          depthRange,
          frame: vsmFrame,
          resources: vsmOwner,
          generation: bindings.vsmFrame!.generation,
          filterNoiseWordOffset: bindings.finalPixelLighting!.plan.filterNoiseOffset / 4,
          accumulate: !bindings.vsmFirstView,
          temporal: temporalFilterEnabled,
          filterPhase: temporalFilterEnabled ? bindings.aoSampleIndex % VSM_FILTER_NOISE_PHASES : 0
        }))
      )
    );
    vsmSamplingConstants = demand.samplingConstants;
    vsmRequested = demand.demand;
    if (plan.products.includes("shadow-allocation")) {
      if (contentVersion === null) {
        throw new Error("Enabled VSM requires its content publication");
      }
      vsmAllocation = graph.withStage("vsm", "vsmAllocatePages", () =>
        owners.vsmAllocatePages.addToGraph(
          graph,
          bind("vsm-allocation-job", (bindings) => ({
            demand: demand.demand,
            priority: demand.priority,
            resources: vsmOwner,
            generation: bindings.vsmFrame!.generation,
            contentVersion: casterInvalidation.contentVersion,
            frameSerial: bindings.vsmGeneration.frameSerial,
            frame: vsmFrame,
            wpo: bindings.vsmWpo,
            materialPublication: bindings.runtime.nativeMaterials?.publication,
            impostorShadowActive: Boolean(request.hasImpostors && owners.impostors !== undefined &&
              bindings.runtime.instanceCount > 0)
          }))
        )
      );
      vsmRequested = vsmAllocation.admitted;
    }
  }
  const materialRecords =
    vsmAllocation !== null
      ? graph.import_resource(
          "material-records",
          { kind: "imported", label: "published material records" },
          bind("material-records", (bindings) => bindings.runtime.materialResources.materialRecords)
        )
      : undefined;
  const needsDirectLight = plan.stages.includes("local-light-work");
  const vertexPayload = graph.import_resource(
    "vertex-payload",
    { kind: "imported", label: "geometry vertex payload" },
    bind("vertex-payload", (bindings) => bindings.job.assets.sparseShading.vertexPayloadHeap)
  );
  const virtualMetadata = request.virtualGeometry
    ? graph.import_resource(
        "virtual-geometry-metadata",
        { kind: "imported", label: "virtual geometry metadata" },
        bind("virtual-geometry-metadata", (bindings) => {
          if (!bindings.runtime.virtualGeometry) throw new Error("Virtual geometry publication changed");
          return bindings.runtime.virtualGeometry.metadata;
        })
      )
    : undefined;
  const virtualBanks = request.virtualGeometry
    ? Array.from({ length: request.virtualBankCount }, (_, bank) =>
        graph.import_resource(
          `virtual-geometry-bank-${bank}`,
          { kind: "imported", label: `virtual geometry bank ${bank}` },
          bind(`virtual-geometry-bank-${bank}`, (bindings) => {
            const resource = bindings.runtime.virtualGeometry?.banks[bank];
            if (!resource) throw new Error(`Virtual geometry bank ${bank} is not resident`);
            return resource;
          })
        )
      )
    : undefined;
  if (vsmAllocation !== null && vsmOwnerBinding !== null && vsmFrameBinding !== null) {
    const geometryRecords = graph.import_resource(
      "vsm-geometry-records",
      { kind: "imported", label: "VSM geometry records" },
      bind("vsm-geometry-records", (bindings) => bindings.job.assets.geometryRecords)
    );
    const meshletRecords = graph.import_resource(
      "vsm-meshlet-records",
      { kind: "imported", label: "VSM meshlet records" },
      bind("vsm-meshlet-records", (bindings) => bindings.job.assets.meshletRecords)
    );
    const meshletVertexIndices = graph.import_resource(
      "vsm-meshlet-vertex-indices",
      { kind: "imported", label: "VSM meshlet vertex indices" },
      bind("vsm-meshlet-vertex-indices", (bindings) => bindings.job.assets.meshletVertexIndices)
    );
    const meshletTriangleIndices = graph.import_resource(
      "vsm-meshlet-triangle-indices",
      { kind: "imported", label: "VSM meshlet triangle indices" },
      bind("vsm-meshlet-triangle-indices", (bindings) => bindings.job.assets.meshletTriangleIndices)
    );
    const vertexStreamData = graph.import_resource(
      "vsm-vertex-stream-data",
      { kind: "imported", label: "VSM vertex stream data" },
      bind("vsm-vertex-stream-data", (bindings) => bindings.job.assets.vertexStreamData)
    );
    const shadowWork = graph.import_resource(
      "shadow-meshlet-work",
      { kind: "imported" },
      bind("shadow-meshlet-work", (bindings) => {
        const shadow = bindings.job.prepared.shadowGeometry;
        if (!shadow) throw new Error("VSM requires Shadow Geometry work publication");
        return shadow.execution.refs;
      })
    );
    const shadow = graph.withStage("vsm", "visibility", () =>
      owners.visibility.addShadowToGraph(
        graph,
        bind("shadow-geometry-job", (bindings) => bindings.job),
        {
          camera: cameraBuffer,
          instances,
          meshletWork: shadowWork,
          allocation: vsmAllocation!.allocation,
          meshletBounds: graph.import_resource(
            "shadow-meshlet-bounds",
            { kind: "imported" },
            bind("shadow-meshlet-bounds", (bindings) => bindings.job.prepared.shadowGeometry!.bounds.records)
          ),
          frameInstances: result.frame.frameInstances,
          productHeap: virtualMetadata,
          productBanks: virtualBanks,
          geometrySources: [
            geometryRecords,
            meshletRecords,
            meshletVertexIndices,
            meshletTriangleIndices,
            vertexStreamData,
            graph.import_resource(
              "shadow-cluster-records",
              { kind: "imported" },
              bind("shadow-cluster-records", (bindings) => bindings.job.assets.clusterRecords)
            ),
            graph.import_resource(
              "shadow-cluster-children",
              { kind: "imported" },
              bind("shadow-cluster-children", (bindings) => bindings.job.assets.clusterChildren)
            )
          ]
        }
      )
    );
    frameInstancesAfterShadow = shadow.frameInstances;
    const atlas = graph.withStage("vsm", "vsmAtlasRaster", () =>
      owners.vsmAtlasRaster.addToGraph(
        graph,
        bind("vsm-atlas-job", (bindings) => ({
          meshletWork: shadow.meshletWork,
          meshletBounds: shadow.meshletBounds,
          workCapacity: Math.max(
            1,
            Math.min(
              bindings.job.prepared.shadowGeometry!.execution.capacity.refs,
              bindings.job.prepared.shadowGeometry!.execution.plan.batches.reduce(
                (maximum, batch) => Math.max(maximum, batch.upperBound), 0
              )
            )
          ),
          publication: {
            runtime: bindings.runtime,
            assets: bindings.job.assets,
            shadow: bindings.job.prepared.shadowGeometry!,
            streaming: bindings.job.streamingRuntime,
            demandFrame: bindings.job.demandFrameIndex,
            demandContext: bindings.job.runtime.scene
          },
          camera: cameraBuffer,
          frameInstances: shadow.frameInstances,
          cameraPosition: [
            bindings.camera.worldMatrix[12]!,
            bindings.camera.worldMatrix[13]!,
            bindings.camera.worldMatrix[14]!
          ],
          viewMatrix: bindings.camera.viewMatrix,
          clipFromWorld: bindings.camera.viewProjectionMatrix,
          frameGeometry: result.frame.frameGeometry,
          depthRange: vsmDepthRange!,
          resources: bindings.vsm!,
          frame: bindings.vsmFrame!,
          generation: bindings.vsmFrame!.generation,
          pageTable: vsmAllocation!.pageTable,
          allocation: vsmAllocation!.allocation,
          metaTable: vsmAllocation!.metaTable,
          contentVersion: vsmAllocation!.contentVersion,
          samplingConstants: vsmSamplingConstants!,
          samplingTarget:
            finalLighting === undefined
              ? undefined
              : {
                  resource: finalLighting,
                  offset: bindings.finalPixelLighting!.plan.descriptorOffset,
                  size: bindings.finalPixelLighting!.plan.descriptorBytes
                },
          instances,
          meshlets: meshletRecords,
          meshletVertices: meshletVertexIndices,
          meshletTriangles: meshletTriangleIndices,
          vertexData: vertexStreamData,
          geometries: geometryRecords,
          materials: materialRecords!,
          productHeap: virtualMetadata,
          productBanks: virtualBanks,
          windField,
          wpo: bindings.vsmWpo,
          impostors: request.hasImpostors ? owners.impostors : undefined
        }))
      )
    );
    vsmAtlasDepth = atlas.atlasDepth;
    vsmContentVersion = atlas.contentVersion;
    if (finalLighting !== undefined) {
      // With a target, the publication pass returns the new version of the
      // Final Pixel directory after copying the VSM descriptor segment. Keep
      // that version for the solar and local-light consumers; without a
      // target, the returned resource is the persistent VSM descriptor store.
      finalLighting = atlas.samplingDescriptors;
    }
    if (vsmOwnerBinding.pageConstants === null) {
      throw new Error("Frame Program VSM sampling constants are unavailable");
    }
    if (vsmSamplingConstants === null) {
      throw new Error("VSM sampling constants have no producer");
    }
  }
  if (request.localShadows && initial.vsm?.atlasDepth) {
    if (vsmAtlasDepth === null) {
      vsmAtlasDepth = graph.import_resource(
        "LocalVSM/depth atlas",
        { kind: "imported", label: "VSM depth atlas" },
        bind("local-vsm-atlas-depth", (bindings) => bindings.vsm!.atlasDepth!)
      );
    }
    const localVsmNode = graph.withStage("vsm", "localVsm", () =>
      graph.add(
        "LocalVSM/demand-allocate-raster",
        bind("local-vsm-frame", (bindings) => ({ bindings })),
        (data, resources, context) => {
          const f = data.bindings;
          if (!f.localVsm?.active || !f.localVsmOwner || !f.vsm?.atlasDepth || !f.localVsmCamera) {
            return;
          }
          const depthRes = resources.get(result.frame.depth) as GPUTexture & { gpu_texture?: GPUTexture };
          f.localVsmOwner.encode(context.encoder as GPUCommandContext, {
            plan: f.localVsm,
            vsmResources: f.vsm,
            runtime: f.runtime,
            scene: f.job.scene,
            mainExecution: f.job.prepared.execution,
            cameraBuffer: f.view.gpu_camera_state.buffer,
            depthTexture: depthRes.gpu_texture ?? depthRes,
            width: result.frame.domain.width,
            height: result.frame.domain.height,
            inverseViewProjection: f.localVsmCamera.inverseViewProjection,
            cameraPosition: f.localVsmCamera.position,
            tanHalfFovY: f.localVsmCamera.tanHalfFovY,
            viewMatrix: f.camera.viewMatrix,
            projectionMatrix: f.camera.projectionMatrix,
            streamingContentRevision: f.job.streamingRuntime?.contentRevision ?? 0,
            demandFrameIndex: f.job.demandFrameIndex,
            sseThreshold: f.job.sseThreshold,
            lightingDirectory: f.finalPixelLighting
              ? { buffer: f.finalPixelLighting.buffer, plan: f.finalPixelLighting.plan }
              : undefined
          });
        }
      )
    );
    localVsmNode.read(result.frame.depth);
    localVsmNode.read(frameInstancesAfterShadow);
    localVsmNode.read(cameraBuffer);
    vsmAtlasDepth = localVsmNode.write(vsmAtlasDepth);
    if (finalLighting !== undefined) {
      finalLighting = localVsmNode.write(finalLighting);
    }
  }
  const transparentGeometryResourcesAfterShadow = request.hasTransparency
    ? transparentGeometryResources.map((resource, index) =>
        index === 1 ? frameInstancesAfterShadow : resource
      )
    : [];
  const lightRecords = needsDirectLight
    ? graph.import_resource(
        "light-records",
        { kind: "imported", label: "scene light records" },
        bind("light-records", (bindings) => bindings.view.environment.lights.buffer_data)
      )
    : undefined;
  const atmosphereEnvironment = !request.physicalEnvironment
    ? undefined
    : graph.import_resource(
        "physical-environment-transmittance",
        { kind: "imported", label: "Physical Environment transmittance" },
        bind(
          "physical-environment-transmittance",
          (bindings) => bindings.environment!.luts.views.transmittance
        )
      );
  const opticalSkyView = request.physicalEnvironment
    ? graph.import_resource(
        "environment-sky-view",
        { kind: "imported" },
        bind(
          "environment-sky-view",
          (bindings) =>
            bindings.environment!.atmosphereView?.skyView ?? bindings.environment!.luts.views.worldSkyView
        )
      )
    : undefined;
  let opticalAerialId: ResourceId | undefined;
  const ensureOpticalAerial = (): ResourceId | undefined => {
    if (!request.physicalEnvironment) {
      return undefined;
    }
    if (opticalAerialId === undefined) {
      opticalAerialId = graph.import_resource(
        "environment-aerial",
        { kind: "imported" },
        bind("environment-aerial", (bindings) => bindings.environment!.atmosphereView!.aerialPerspective)
      );
    }
    return opticalAerialId;
  };
  const opticalSkyIrradiance =
    request.physicalEnvironment &&
    (request.fog ||
      frameHasOit(request) ||
      frameHasSeparateTranslucency(request) ||
      frameHasRefractiveTransmission(request))
      ? graph.import_resource(
          "environment-sky-irradiance",
          { kind: "imported" },
          bind("environment-sky-irradiance", (bindings) => bindings.environment!.luts.views.irradiance)
        )
      : undefined;
  const localTransparentFrame = bind("transparent-local-frame", (bindings) => ({ bindings }));
  const clusters =
    lightRecords === undefined
      ? undefined
      : graph.withStage("local-light-work", "localLightWork", () =>
          owners.localLightWork.addToGraph(
            graph,
            bind("local-light-work-job", (bindings) => ({ frame: bindings.localLightWork! })),
            {
              parameters: bind("local-light-parameters", (bindings) => bindings.localLightWork!.parameters),
              lookup: bind("local-light-lookup", (bindings) => bindings.localLightWork!.lookup),
              data: bind("local-light-data", (bindings) => bindings.localLightWork!.data)
            },
            {
              depth: result.frame.depth,
              database: lightRecords,
              lookup: finalLighting,
              media:
                request.fog && fogParamsResource !== undefined && fogVolumesResource !== undefined
                  ? { parameters: fogParamsResource, volumes: fogVolumesResource }
                  : undefined,
              transparent: request.hasTransparency
                ? {
                    work: transparentGeometryResourcesAfterShadow[0]!,
                    instances: transparentGeometryResourcesAfterShadow[1]!,
                    metadata: transparentGeometryResourcesAfterShadow[2]!,
                    product: virtualMetadata,
                    banks: virtualBanks,
                    execution: () => localTransparentFrame.bindings.job.prepared.execution.transparent!,
                    geometry: () => {
                      const frame = localTransparentFrame.bindings;
                      return nativeWinnerGeometry(
                        frame.job.prepared.execution.transparent ?? frame.job.prepared.execution,
                        frame.runtime
                      );
                    },
                    capacity: initial.job.prepared.execution.transparent!.capacity.refs
                  }
                : undefined
            }
          )
        );
  if (clusters && finalLighting !== undefined) {
    finalLighting = clusters.lookup;
  }
  // R2.01: Every scene-query consumer reads ONE frozen same-frame WorldSceneQuerySnapshot
  // published before FrameGraph passes (single ownership, identical geometry/optics/addresses epochs).
  const resolveInlineQuery = (f: SceneFrameBindings) => f.worldQuery?.inlineQuery ?? null;
  const resolveCoverageMaterials = (f: SceneFrameBindings) => f.worldQuery?.coverageMaterials ?? null;

  // Card H2 Pillar 4 / M2: Shared 64x36x32 Froxel / Forward-Transparency Shadow Volume (1.125 MiB).
  // Decoupled from fog switch: active whenever shadowed Froxel Fog OR forward OIT/SeparateTranslucency needs it;
  // SolidGlassRefraction traces exact CWBVH-8 sun shadows + screen-sky visibility directly, so glass-only scenes
  // pay strictly 0 Pass / 0 B for SharedShadowVolume!
  const hasForwardTransp = request.hasOit || request.hasSeparateTranslucency;
  const wantSharedShadowVolume =
    request.physicalEnvironment &&
    ((request.fog && fogParamsResource !== undefined) || hasForwardTransp);
  let sharedShadowVolumeToken: ResourceId | undefined;
  if (wantSharedShadowVolume) {
    const shvNode = graph.add(
      "SharedShadowVolume/froxel",
      bind("shared-shadow-volume-frame", (bindings) => ({ bindings })),
      (data, resources, context) => {
        const f = data.bindings;
        const shvOwner = f.sharedShadowVolumeOwner;
        if (!shvOwner || !f.environment) {
          return;
        }
        const pe = f.view.environment.scene.physical_environment;
        const fogActive = Boolean(f.fog?.enabled && f.fog.froxelEnabled && f.fog.snapshot.height.shadows);
        const shadowQuery = resolveInlineQuery(f);
        const transpActive =
          !captureAmortizationOff("revert.m2-shv-decouple-fog") &&
          hasForwardTransp &&
          pe.solarEnabled &&
          pe.sunDirectionWorld[1]! > -0.15 &&
          (vsmAtlasDepth !== null || shadowQuery !== null);
        if (!fogActive && !transpActive) {
          shvOwner.releaseResources();
          return;
        }
        const command = context.encoder as GPUCommandContext;
        const sunDir = pe.sunDirectionWorld;
        const camWorld: readonly [number, number, number] = [
          f.camera.worldMatrix[12]!,
          f.camera.worldMatrix[13]!,
          f.camera.worldMatrix[14]!
        ];
        const nearDist = f.fog?.froxelNear ?? Math.max(0.25, f.camera.near);
        const farDist = f.fog?.froxelMaxDistance ?? Math.min(300.0, f.camera.far);
        const encoded = shvOwner.encode({
          command,
          inverseViewProjection: f.view.gpu_camera_state.view_projection_matrix_inverse,
          currViewProjection: f.view.gpu_camera_state.viewProjectionMatrix,
          cameraPosition: camWorld,
          sunDirectionToLight: [sunDir[0]!, sunDir[1]!, sunDir[2]!],
          nearDistance: nearDist,
          farDistance: farDist,
          frameIndex: f.aoSampleIndex,
          resetHistory: f.restirReset === true,
          vsm:
            vsmAtlasDepth !== null && vsmSamplingConstants !== null && f.finalPixelLighting !== null
              ? {
                  constants: resources.get(vsmSamplingConstants) as GPUBuffer,
                  descriptors: {
                    buffer: resources.get(finalLighting!) as GPUBuffer,
                    offset: f.finalPixelLighting.plan.descriptorOffset,
                    size: f.finalPixelLighting.plan.descriptorBytes
                  },
                  atlas: resolveTextureView(resources.get(vsmAtlasDepth)),
                  sampler: owners.surface.neutralLightingEntries.find((e) => e.binding === 16)!
                    .resource as GPUSampler
                }
              : null,
          clouds: f.environment.clouds
            ? {
                parameters: f.environment.clouds.parameters,
                bsm: f.environment.clouds.bsm
              }
            : null,
          shadowQuery
        });
        f.startupOpticalReceipt?.markSharedShadow(encoded && shadowQuery !== null);
      }
    );
    shvNode.read(cameraBuffer);
    if (finalLighting !== undefined) shvNode.read(finalLighting);
    if (vsmAtlasDepth !== null) shvNode.read(vsmAtlasDepth);
    if (vsmSamplingConstants !== null) shvNode.read(vsmSamplingConstants);
    if (cloudProducts?.parameters !== undefined) shvNode.read(cloudProducts.parameters);
    sharedShadowVolumeToken = shvNode.create("SharedShadowVolume/ready token", {
      kind: "transient_buffer",
      size: 4,
      usage: GPUBufferUsage.STORAGE
    });
  }

  if (request.clouds) {
    const owner = initial.clouds!;
    // M6 §2.3: allocate cloud grid at internal resolution (not max(internal, output)) so 0.67x saves 2.25x cloud pixels.
    const cloudTargetW = request.internalWidth;
    const cloudTargetH = request.internalHeight;
    const products = owner.allocate(
      cloudTargetW,
      cloudTargetH,
      initial.environment!.clouds!.viewDivisor,
      initial.environment!.clouds!.viewPhaseStride
    );
    const imported = (
      name: string,
      select: (p: typeof products, owner: typeof initial.clouds) => GPUBuffer | GPUTexture
    ): ResourceId =>
      graph.import_resource(
        name,
        { kind: "imported" },
        bind(name, (bindings) =>
          select(
            bindings.clouds!.allocate(
              cloudTargetW,
              cloudTargetH,
              bindings.environment!.clouds!.viewDivisor,
              bindings.environment!.clouds!.viewPhaseStride
            ),
            bindings.clouds
          )
        )
      );
    cloudProducts = {
      luminance: imported("Cloud/current L", (_p, owner) => owner!.output[0]),
      transmission: imported("Cloud/current T", (_p, owner) => owner!.output[1]),
      parameters: imported("Cloud/view parameters", (p) => p.parameters)
    };
    const node = graph.add(
      "Cloud/current sky integration",
      bind("cloud-frame", (bindings) => ({ bindings })),
      (data, resources, context) => {
        const f = data.bindings;
        const command = context.encoder as GPUCommandContext;
        const depth = resources.get(result.frame.depth) as GPUTexture & { gpu_texture?: GPUTexture };
        const hzbRes =
          builtHzb !== undefined
            ? (resources.get(builtHzb) as GPUTexture & { gpu_texture?: GPUTexture })
            : null;
        f.clouds!.encode(
          command,
          f.environment!.clouds!,
          resources.get(cameraBuffer) as GPUBuffer,
          f.environment!.parameters,
          depth.gpu_texture ?? depth,
          f.environment!.luts.views.transmittance,
          f.environment!.atmosphereView!.aerialPerspective,
          f.environment!.luts.sampler,
          f.environment!.clouds!.sampledTime,
          `${f.environment!.clouds!.revision}`,
          f.reflectionReset,
          hzbRes ? (hzbRes.gpu_texture ?? hzbRes) : null
        );
        f.startupOpticalReceipt?.produce("clouds", command, [f.clouds!.luminance, f.clouds!.transmission, f.environment!.clouds!.parameters], true);
      }
    );
    node.read(cameraBuffer);
    node.read(result.frame.depth);
    if (builtHzb !== undefined) {
      node.read(builtHzb);
    }
    node.read(cloudProducts.parameters);
    cloudProducts.luminance = node.write(cloudProducts.luminance);
    cloudProducts.transmission = node.write(cloudProducts.transmission);
  }
  const temporalAoConsumer =
    temporalFilterEnabled &&
    (request.debugView === undefined ||
      request.debugView === RenderDebugViewValue.None ||
      request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal);
  const bindRadiometry = (
    name: string,
    resolve: (runtime: import("../temporal/GpuRadiometryPass.js").GpuRadiometryPass) => GPUBuffer
  ): ResourceId =>
    graph.import_resource(
      `radiometry/${name}`,
      { kind: "imported", label: `Radiometry ${name}` },
      bind(`radiometry/${name}`, (bindings) => resolve(bindings.radiometry))
    );
  const gpuPreviousExposure = owners.radiometry.importPreviousExposure(graph, bindRadiometry);
  const gpuPriorExposure = owners.radiometry.importPriorExposure(graph, bindRadiometry);
  const surfaceEnvironment = !request.hasLit || request.bootstrapShading
    ? undefined
    : request.environmentSource === "authored"
      ? {
          diffuse: graph.import_resource(
            "Lighting/authored diffuse irradiance",
            { kind: "imported" },
            bind(
              "lighting-authored-diffuse",
              (bindings) => bindings.view.environment.lights.authoredIbl.views.diffuse
            )
          ),
          specular: graph.import_resource(
            "Lighting/authored filtered specular",
            { kind: "imported" },
            bind(
              "lighting-authored-specular",
              (bindings) => bindings.view.environment.lights.authoredIbl.views.specular
            )
          ),
          dfg: graph.import_resource(
            "Lighting/authored DFG",
            { kind: "imported" },
            bind(
              "lighting-authored-dfg",
              (bindings) => bindings.view.environment.lights.authoredIbl.views.dfg
            )
          )
        }
      : request.environmentSource !== "physical"
        ? undefined
        : {
            diffuse: graph.import_resource(
              "Lighting/sky diffuse irradiance",
              { kind: "imported" },
              bind("lighting-sky-diffuse", (bindings) => bindings.environment!.ibl!.views.diffuse)
            ),
            specular: graph.import_resource(
              "Lighting/sky filtered specular",
              { kind: "imported" },
              bind("lighting-sky-specular", (bindings) => bindings.environment!.ibl!.views.specular)
            ),
            dfg: graph.import_resource(
              "Lighting/DFG",
              { kind: "imported" },
              bind("lighting-dfg", (bindings) => bindings.environment!.ibl!.views.dfg)
            )
          };
  if (request.hasLit && !request.bootstrapShading && (lightRecords === undefined || clusters === undefined)) {
    throw new Error("Native Surface requires LocalLightWork providers");
  }
  let reflectionCapture = -1;
  let reflectionDiagnostic = -1;
  let reflectionState = -1;
  let nativeHdr = -1;
  let giField: ResourceId | undefined;
  let giVisibility: ResourceId | undefined;
  let giMeta: ResourceId | undefined;
  let giOctFiltered: ResourceId | undefined;
  let giProbeGeom: ResourceId | undefined;
  let giEnvDiffuse: ResourceId | undefined;
  let giEnvVisibility: ResourceId | undefined;
  let groundCoverVis: ResourceId | undefined;
  let groundCoverDepth: ResourceId | undefined;
  let sunShadowMask: ResourceId | undefined;
  const nativeLightingEntries = (
    frame: SceneFrameBindings,
    resources: { get(id: ResourceId): unknown },
    options?: { readonly includeAo?: boolean }
  ): GPUBindGroupEntry[] => {
    const entries: GPUBindGroupEntry[] = [];
    if (request.kind !== "scene") {
      throw new Error("Native Surface requires a scene");
    }
    if (request.bootstrapShading) {
      if (!frame.environment) throw new Error("Bootstrap Surface requires physical sun parameters");
      return nativeSurfacePhysicalSunEntries({ parameters: frame.environment.parameters });
    }
    if (request.hasLit) {
      entries.push(
        { binding: 0, resource: { buffer: resources.get(lightRecords!) as GPUBuffer } },
        { binding: 1, resource: { buffer: resources.get(clusters!.parameters) as GPUBuffer } },
        {
          binding: 2,
          resource: {
            buffer: resources.get(clusters!.lookup) as GPUBuffer
          }
        },
        { binding: 9, resource: { buffer: resources.get(lightingRanges!) as GPUBuffer } },
        { binding: 3, resource: { buffer: resources.get(clusters!.data) as GPUBuffer } },
        owners.surface.ltcGgxLutBindingEntry,
        owners.surface.localVsmCompareSamplerEntry,
        ...(surfaceEnvironment === undefined
          ? owners.surface.absentEnvironmentEntries
          : [
              { binding: 5, resource: resolveTextureView(resources.get(surfaceEnvironment.diffuse)) },
              { binding: 6, resource: resolveTextureView(resources.get(surfaceEnvironment.specular)) },
              { binding: 7, resource: resolveTextureView(resources.get(surfaceEnvironment.dfg)) },
              {
                binding: 15,
                resource:
                  request.environmentSource === "authored"
                    ? frame.view.environment.lights.authoredIbl.sampler
                    : frame.environment!.ibl!.sampler
              }
            ]),
        ...owners.surface.neutralLightingEntries.map((entry) => {
          if (entry.binding === 8 && vsmSamplingConstants !== null) {
            return { binding: 8, resource: { buffer: resources.get(vsmSamplingConstants) as GPUBuffer } };
          }
          if (entry.binding === 10 && vsmAtlasDepth !== null) {
            return { binding: 10, resource: resolveTextureView(resources.get(vsmAtlasDepth)) };
          }
          return entry;
        })
      );
      if (frame.environment !== null) {
        entries.push(
          { binding: 14, resource: frame.environment.luts.views.transmittance },
          { binding: 20, resource: owners.surface.solarSampler },
          ...nativeSurfacePhysicalSunEntries({
            parameters: frame.environment.parameters
          })
        );
        if (request.clouds) entries.push(...cloudEntries(frame.environment.clouds!, 21, true));
      }
    }
    return entries;
  };
  const appendLateResolveLightingEntries = (
    frame: SceneFrameBindings,
    resources: { get(id: ResourceId): unknown },
    entries: GPUBindGroupEntry[],
    includeSurfaceWeather = true
  ): void => {
    const material = frame.runtime.nativeMaterials!;
    const texture = (id: ResourceId): GPUTexture => {
      const resource = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
      return resource.gpu_texture ?? resource;
    };
    if (giField !== undefined && giVisibility !== undefined && giMeta !== undefined) {
      entries.push(
        { binding: 17, resource: resolveTextureView(resources.get(giField)) },
        { binding: 18, resource: resolveTextureView(resources.get(giVisibility)) },
        { binding: 19, resource: resolveTextureView(resources.get(giMeta)) }
      );
    } else if (material.giConsumed) {
      entries.push(...owners.surface.neutralGiEntries);
    }
    if (includeSurfaceWeather) {
      if (surfaceWeatherUniform !== undefined && precipitationOcclusionPacked !== undefined) {
        entries.push(
          { binding: 23, resource: { buffer: resources.get(surfaceWeatherUniform) as GPUBuffer } },
          { binding: 24, resource: { buffer: resources.get(precipitationOcclusionPacked) as GPUBuffer } }
        );
      } else {
        entries.push(...owners.surface.neutralSurfaceWeatherEntries);
      }
      const canopyVolBuf = frame.view.impostorAtlas.canopyVolumeBuffer;
      if (canopyVolBuf !== null) {
        entries.push({ binding: 25, resource: { buffer: canopyVolBuf } });
      } else {
        entries.push(owners.surface.neutralCanopyVolumeEntry);
      }
    }
    entries.push(owners.surface.neutralLocalContactShadowEntry);
    if (frame.ambientFillUniform !== undefined) {
      entries.push({
        binding: NATIVE_AMBIENT_FILL_BINDING,
        resource: { buffer: frame.ambientFillUniform }
      });
    }
  };
  const prepareNative = (
    data: { bindings: SceneFrameBindings },
    resources: { get(id: ResourceId): unknown },
    includeLateLighting = true
  ): NativeSurfaceFrame => {
    const frame = data.bindings;
    const material = frame.runtime.nativeMaterials!;
    const texture = (id: ResourceId): GPUTexture => {
      const resource = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
      return resource.gpu_texture ?? resource;
    };
    const entries = nativeLightingEntries(frame, resources, { includeAo: includeLateLighting });
    if (includeLateLighting) {
      appendLateResolveLightingEntries(frame, resources, entries);
    } else {
      // Pass 1 (GBuffer) only needs surface weather + canopy volume; VBAO/GI/SunShadow bind in DeferredResolve.
      if (surfaceWeatherUniform !== undefined && precipitationOcclusionPacked !== undefined) {
        entries.push(
          { binding: 23, resource: { buffer: resources.get(surfaceWeatherUniform) as GPUBuffer } },
          { binding: 24, resource: { buffer: resources.get(precipitationOcclusionPacked) as GPUBuffer } }
        );
      } else {
        entries.push(...owners.surface.neutralSurfaceWeatherEntries);
      }
      const canopyVolBuf = frame.view.impostorAtlas.canopyVolumeBuffer;
      if (canopyVolBuf !== null) {
        entries.push({ binding: 25, resource: { buffer: canopyVolBuf } });
      } else {
        entries.push(owners.surface.neutralCanopyVolumeEntry);
      }
    }
    const makeVbaoParams = (): InlineVbaoParamsInput | undefined =>
      request.aoProfile === "off"
        ? undefined
        : {
            width: request.internalWidth,
            height: request.internalHeight,
            projection: frame.view.gpu_camera_state.projectionMatrix,
            viewMatrix: frame.camera.viewMatrix,
            radiusMeters: frame.ambientOcclusion.radiusMeters,
            metersPerWorldUnit: frame.ambientOcclusion.metersPerWorldUnit,
            strength: frame.ambientOcclusion.strength,
            finalValuePower: frame.ambientOcclusion.finalValuePower,
            noiseIndex: vbaoNoiseIndex(
              frame.aoSampleIndex,
              temporalAoConsumer,
              frame.ambientOcclusion.mode
            ),
            giActive: request.globalIllumination !== undefined,
            mode: frame.ambientOcclusion.mode
          };
    const surfaceFrame: NativeSurfaceFrame = {
      diagnostic: {
        mode: nativeSurfaceDebugMode(request.debugView),
        source: frame.virtualTextures?.debugSelection.source ?? 0xffffffff,
        borders: frame.virtualTextures?.debugSelection.borders ?? false
      },
      virtualFeedback: frame.virtualTextures?.frameFeedback,
      width: request.internalWidth,
      height: request.internalHeight,
      generation: 1,
      generationSource: frame.job.prepared.execution.refs,
      frameIndex: frame.frameIndex,
      lightingDiagnostic: frame.view.environment.scene.physical_environment.lightingDiagnostic,
      giContactOcclusion:
        request.globalIllumination !== undefined
          ? (captureAmortizationOff("revert.comp-single-ao") && (frame.gi?.owner.contactOcclusion ?? 0) === 0
              ? 0.75
              : (frame.gi?.owner.contactOcclusion ?? 0))
          : 0,
      giWorldCandidate: frame.gi?.active === true,
      giFade: frame.gi?.fade ?? 1,
      cameraPosition: [
        frame.camera.worldMatrix[12]!,
        frame.camera.worldMatrix[13]!,
        frame.camera.worldMatrix[14]!
      ],
      preExposure: resources.get(gpuPreviousExposure) as GPUBuffer,
      viewMatrix: frame.camera.viewMatrix,
      camera: frame.view.gpu_camera_state.buffer,
      output: texture(nativeHdr),
      depthPyramid: includeLateLighting && builtHzb !== undefined ? texture(builtHzb) : undefined,
      vbaoParams: includeLateLighting ? makeVbaoParams() : undefined,
      sunShadowMask: includeLateLighting && sunShadowMask !== undefined ? texture(sunShadowMask) : undefined,
      hasActiveSunShadows: sunShadowMask !== undefined,
      visibility: texture(result.frame.visibilityKey),
      depth: frame.depth.gpu_texture,
      reactive: texture(reactive),
      temporalActive: frameTemporalPolicy(request) !== "bypass",
      mipBias: resolveTsrMipBias(frame),
      mipSafety: mipSafetyId !== undefined ? texture(mipSafetyId) : undefined,
      geometry: nativeWinnerGeometry(frame.job.prepared.execution, frame.runtime),
      publication: material.publication,
      routes: material.routes,
      lightingEntries: entries,
      wind: frame.view.globalWind.bindings,
      hasActiveLocalLightWork:
        frame.view.environment.lights.activeLocalLightIds.length > 0 ||
        frame.view.environment.lights.directionalLights.count > 0,
      hasActiveLocalShadows: Boolean(frame.localVsm?.active),
      hasActiveLocalContactShadows: false,
      hasDeferredExtended: material.hasDeferredExtended,
      hasDeferredEon: material.hasDeferredEon,
      hasDeferredSlab1: material.hasDeferredSlab1,
      hasDeferredF90Tail:material.hasDeferredF90Tail,
      reflectionF90:material.hasReflectionF90Lobes,
      publishReflectionLobes: needsFrameLobes(frame, material.hasDeferredCoat, material.hasDeferredIndependent),
      hasDeferredSlab2: material.hasDeferredSlab2,
      hasDeferredCoat: material.hasDeferredCoat,
      hasDeferredTranslucency: material.hasDeferredTranslucency,
      hasAmbientFill: frame.view.environment.lights.hasAmbientFill,
      microDispatch: scheme2bEnabledFor(frame)
        ? {
            buffer: frame.job.prepared.execution.microDispatchArgs,
            tilesOffset: VIEW_GEOMETRY_DISPATCH_OFFSETS.microTiles,
            denseOffset: VIEW_GEOMETRY_DISPATCH_OFFSETS.microDense
          }
        : undefined
    };
    owners.surface.prepareFrameNow(surfaceFrame);
    return surfaceFrame;
  };

  const temporalPolicy = frameTemporalPolicy(request);
  const inlineTemporalClassify = frameUsesInlineTemporalClassification(request);
  const temporalDebug =
    request.debugView === RenderDebugViewValue.Velocity ||
    request.debugView === RenderDebugViewValue.HistoryValidity ||
    request.debugView === RenderDebugViewValue.Reactive;
  // Color resolve, SunShadow, Reflections, MIP de-occlusion, and demanded debug share one exact history import.
  const previousIdentity =
    temporalPolicy !== "bypass" || temporalDebug || reflectionsActive || request.hasSunShadow || request.globalIllumination!==undefined
      ? graph.import_resource(
          "Temporal/previous identity",
          { kind: "imported", domain: "internal-full" },
          bindSeed("previous-identity", (owner) => owner.frame.previousIdentity)
        )
      : undefined;
  const previousDepthId =
    temporalPolicy !== "bypass"
      ? graph.import_resource(
          "Temporal/previous depth",
          { kind: "imported", domain: "internal-full", label: "depth32float previous" },
          bind("previous-depth", (bindings) => bindings.previousDepth ?? bindings.depth)
        )
      : undefined;

  // M6 §2.3: pre-GBuffer lightweight (< 0.08 ms) de-occlusion MIP safety factor `d_safe` (0 Pass / 0 B in bypass).
  let mipSafetyId: ResourceId | undefined;
  if (usesDeferred && temporalPolicy !== "bypass" && previousDepthId !== undefined && previousIdentity !== undefined) {
    mipSafetyId = graph.withStage("surface-gbuffer", "NativeTemporalSeed", () =>
      owners.temporalSeed.addMipDisocclusionToGraph(
        graph,
        {
          depth: result.frame.depth,
          previousDepth: previousDepthId,
          identity,
          previousIdentity,
          seed,
          viewBuffer: seedView,
          instanceRevs,
          sourceInstances: instances
        },
        bindSeed
      )
    );
  }

  // G-Buffer-First (Wave 1 + Wave 2.5 Scheme 2B): Pass 1 `NativeSurface/GBuffer` shades
  // surviving Micro-Tri / Hashed / Unlit VisBuffer pixels into the shared Split MRT (0.00 ms
  // auto-skip when micro_written == 0), then ContactAO & GI read normal-mapped RT2 directly.
  if (usesDeferred) {
    const gbufferNode = graph.withStage("surface-gbuffer", "NativeSurface", () =>
      graph.add("NativeSurface/GBuffer", nativeFrame, (data, resources, context) => {
        prepareNative(data, resources, false);
        const command = context.encoder as GPUCommandContext;
        owners.surface.encodeGBuffer(command.gpu_encoder);
      })
    );
    if (mipSafetyId !== undefined) {
      gbufferNode.read(mipSafetyId);
    }
    for (const resource of vtResources) {
      gbufferNode.read(resource);
    }
    if (vtFeedback !== undefined) {
      vtFeedback = gbufferNode.write(vtFeedback);
    }
    for (const id of [
      cameraBuffer,
      result.frame.visibilityKey,
      result.frame.depth,
      result.frame.meshletWork.records,
      frameInstancesAfterShadow,
      result.frame.frameGeometry,
      vertexPayload,
      gpuPreviousExposure,
      lightRecords,
      clusters?.parameters,
      clusters?.lookup,
      clusters?.data,
      finalLighting,
      lightingRanges,
      surfaceEnvironment?.diffuse,
      surfaceEnvironment?.specular,
      surfaceEnvironment?.dfg,
      vsmSamplingConstants,
      vsmAtlasDepth,
      vsmContentVersion,
      physicalEnvironmentSun,
      atmosphereEnvironment,
      windField,
      surfaceWeatherUniform,
      precipitationOcclusionPacked,
      virtualMetadata,
      ...(virtualBanks ?? [])
    ]) {
      if (id !== undefined && id !== null) {
        gbufferNode.read(id);
      }
    }
    nativeHdr = gbufferNode.create("NativeSurface/HDR", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "rgba16float",
      domain: "internal-full",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST
    });
    gbufferNode.read(executionTilesReady);
    gbufferNode.read(reactive);
    if (deferredGbufToken !== undefined) {
      gbufferNode.read(deferredGbufToken);
    }
    reactive = gbufferNode.write(reactive);
    deferredGbufToken = gbufferNode.write(deferredGbufToken!);
  }

  // Half-res 32-bit Visibility Bitmask AO + Bitmask-GGX consumes builtHzb and upsamples inside Pass 2B.
  if (request.aoProfile !== "off" && builtHzb === undefined) {
    throw new Error("Inline 32-bit VBAO requires the shared UnifiedDepthPyramid (hzb)");
  }

  const hasRefractiveCaustics = frameHasRefractiveCaustics(request);
  const sceneLightingField = request.sceneLightingField ?? captureSceneFieldCandidate();
  const currentSceneLightingFromGraph = (graphEnabled: boolean): boolean =>
    graphEnabled && captureSceneFieldCandidate();
  let causticWorldReady: ResourceId | undefined;
  if (
    sceneLightingField &&
    hasRefractiveCaustics &&
    usesDeferred &&
    (request.physicalEnvironment || request.hasLit) &&
    request.debugView !== RenderDebugViewValue.AmbientOcclusionTemporal
  ) {
    const source = graph.withStage("surface", "Caustic world photon source", () =>
      graph.add("Caustics/current world photon source", nativeFrame, (data, resources, context) => {
        if (!captureSceneFieldCandidate()) {
          return;
        }
        const f = data.bindings;
        const command = context.encoder as GPUCommandContext;
      const wq=f.worldQuery,query=resolveInlineQuery(f),owner=f.refractiveCausticsOwner;
      if(!owner||!query||!wq?.epochsConsistent||wq.command!==command)return;
      const depth=resources.get(result.frame.depth) as GPUTexture&{gpu_texture?:GPUTexture};
      const pe=f.view.environment.scene.physical_environment;
      const sunDir=[pe.sunDirectionWorld[0]!,pe.sunDirectionWorld[1]!,pe.sunDirectionWorld[2]!] as const;
      const sunActive=Boolean(request.physicalEnvironment)&&pe.solarEnabled&&sunDir[1]>0;
      const sunIrr=sunActive?(pe.source==="physical"?physicalGroundSunIrradiance(pe.sunIrradiance,sunDir[1]):([pe.sunIrradiance[0]!,pe.sunIrradiance[1]!,pe.sunIrradiance[2]!] as const)):[0,0,0] as const;
      owner.encodeDetailed({command,width:request.internalWidth,height:request.internalHeight,
        viewProjection:f.view.gpu_camera_state.viewProjectionMatrix,inverseViewProjection:f.view.gpu_camera_state.view_projection_matrix_inverse,
        cameraPosition:[f.camera.worldMatrix[12]!,f.camera.worldMatrix[13]!,f.camera.worldMatrix[14]!],
        sunDirectionToLight:sunDir,sunIrradiance:sunIrr,sunActive,sunTanRadius:sceneSunTanAngularRadius(f),
        punctualLights:f.refractivePunctualLights??[],rectLights:f.refractiveRectLights??[],
        preExposure:f.preExposure.multiplier,casterBounds:f.refractiveCasterBounds,casters:f.refractiveCasters,
        deferredRt2:owners.surface.preparedDeferredRt2,sceneDepth:depth.gpu_texture??depth,
        shadowQuery:query,coverageMaterials:resolveCoverageMaterials(f),hasMaskedMaterials:f.runtime.nativeMaterials?.hasMask===true,
        revertSingleUnionGrid:captureAmortizationOff("revert.m5-caustics"),disableDemandCulling:true,
        preCulledCasterCount:f.preCulledCausticCasterCount??0,preCulledEmitterCount:f.preCulledCausticEmitterCount??0,
        deferResolve:true,worldSourceLease:wq.epochs.leaseSerial,worldPhotonBudgetBytes:f.causticWorldBudgetBytes?.()??0,sourceFog:f.fog??null,sourceAir:f.environment??null,sourceClouds:request.clouds===true,sunSourceRevision:pe.celestialRevision,receiverFrameIndex:f.frameIndex,unsupportedWorldCasterCount:f.unsupportedWorldCausticCasterCount??0});
    }));
    source.read(result.frame.depth);source.read(cameraBuffer);source.read(gpuPreviousExposure);
    if(deferredGbufToken!==undefined)source.read(deferredGbufToken);
    if(physicalEnvironmentSun!==undefined)source.read(physicalEnvironmentSun);
    if(finalLighting!==undefined)source.read(finalLighting);
    for(const id of vtResources){if(id!==undefined&&id!==null)source.read(id);}
    if(vtFeedback!==undefined)vtFeedback=source.write(vtFeedback);
    causticWorldReady=source.create("Caustics/current photon product ready",{kind:"transient_buffer",size:4,usage:GPUBufferUsage.STORAGE});
  }
  // Real-Time GI consumes the shared UnifiedDepthPyramid (`builtHzb`, `.y = maxReverseZ`).
  if (request.globalIllumination !== undefined) {
    if (builtHzb === undefined) {
      throw new Error("GI requires the shared UnifiedDepthPyramid (hzb)");
    }
    const gi = graph.withStage("global-illumination", "GI", () =>
      graph.add("GI/world compose and screen probes", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const encodedGi = frame.gi!.owner.encode(frame.gi!, {
          depth: texture(result.frame.depth),
          nearest: texture(builtHzb),
          camera: frame.view.gpu_camera_state.buffer,
          geometry: nativeWinnerGeometry(frame.job.prepared.execution, frame.runtime),
          instanceId: texture(identity),
          gbufRt2: usesDeferred ? owners.surface.preparedDeferredRt2 : undefined,
          gbufFrameIndex: frame.frameIndex,
          previousReceiverIdentity:previousIdentity!==undefined&&frame.temporalSeed.frame.previousValid?{
            texture:texture(previousIdentity),revisions:resources.get(instanceRevs) as GPUBuffer,
            currBase:frame.temporalSeed.frame.currRevBase,prevBase:frame.temporalSeed.frame.prevRevBase
          }:undefined,
          prevLit:
            frame.prevLit?.snapshot(
              frame.frameIndex,
              frame.gi!.resetHistory,
              request.internalWidth,
              request.internalHeight
            ) ?? null,
          // M1: same sun VSM inputs as the froxel fog (atlas raster + sampling publication ran in the vsm stage).
          sunVsm:
            vsmAtlasDepth !== null && vsmSamplingConstants !== null && finalLighting !== undefined && frame.finalPixelLighting
              ? {
                  constants: resources.get(vsmSamplingConstants) as GPUBuffer,
                  descriptors: {
                    buffer: resources.get(finalLighting) as GPUBuffer,
                    offset: frame.finalPixelLighting.plan.descriptorOffset,
                    size: frame.finalPixelLighting.plan.descriptorBytes
                  },
                  atlas: resolveTextureView(resources.get(vsmAtlasDepth)),
                  sampler: owners.surface.neutralLightingEntries.find((e) => e.binding === 16)!.resource as GPUSampler
                }
              : undefined,
          preExposureBuffer: resources.get(gpuPreviousExposure) as GPUBuffer,
          prevPreExposureBuffer: resources.get(gpuPriorExposure) as GPUBuffer,
          surfaceWeather:
            surfaceWeatherUniform !== undefined && precipitationOcclusionPacked !== undefined && frame.precipitationOcclusion?.active
              ? {
                  uniform: resources.get(surfaceWeatherUniform) as GPUBuffer,
                  occlusionPacked: resources.get(precipitationOcclusionPacked) as GPUBuffer,
                  stateKey: frame.precipitationOcclusion.surfaceStateKey
                }
              : null,
          tanSunAngularRadius:sceneSunTanAngularRadius(frame),sourceExactTransport:frame.secondaryTransport,sourceChartRequested:reflectionsActive,sourceVisibilityEnabled:frame.forwardVisibilityEnabled,sourceFog:frame.fog??null,causticProduct:frame.refractiveCausticsOwner?.currentWorldPhotonProduct(context.encoder as GPUCommandContext)??null,sourceMediumBounds:frame.secondaryMediumBounds,sourceEnvironment:secondaryEnvironmentFor(frame,request.environmentSource),
          needWorldSdf: Boolean(request.fog && request.physicalEnvironment && frame.fog?.enabled)
        });
        const receipt = frame.startupOpticalReceipt;
        if (receipt) {
          const command = context.encoder as GPUCommandContext;
          const g = frame.gi!;
          const wq = g.input.worldQuery;
          const skippedColdSourceExact = Array.from(
            frame.secondaryTransport?.sourceExactPrimaryReadiness?.values() ?? []
          ).some((entry) => entry.commandId === command.id && entry.skippedColdPrimary);
          const sourceExactReceipt =
            frame.secondaryTransport?.lastDomainReceipts.get("gi-source-exact");
          const currentSourceExact =
            sourceExactReceipt?.commandId === command.id ? sourceExactReceipt : undefined;
          const sourceExactUnsupported =
            currentSourceExact?.taskState === "unsupported-capability";
          const sourceExactInvalid =
            currentSourceExact?.taskState === "invalid-input";
          const sourceExactBlocked =
            currentSourceExact !== undefined &&
            (currentSourceExact.taskState === "wait-dependency" ||
              currentSourceExact.taskState === "wait-budget" ||
              currentSourceExact.taskState === "cancelled-stale");
          const worldValid =
            wq !== null &&
            wq.command === command &&
            wq.ready &&
            wq.epochsConsistent &&
            wq.fullMaterials !== null;
          const giProduced =
            encodedGi &&
            g.active &&
            g.command === command &&
            g.receiverCurrent !== undefined &&
            worldValid &&
            !skippedColdSourceExact &&
            !sourceExactUnsupported &&
            !sourceExactInvalid &&
            !sourceExactBlocked;
          const giQualification = sourceExactInvalid
            ? "invalid"
            : sourceExactUnsupported
              ? "unsupported"
              : giProduced
                ? "exact-complete"
                : "pending";
          const giReason = sourceExactInvalid
            ? (currentSourceExact?.reason ?? "GI source-exact input invalid")
            : sourceExactUnsupported
              ? (currentSourceExact?.reason ?? "GI source-exact exceeds supported capability")
              : skippedColdSourceExact || sourceExactBlocked
                ? (currentSourceExact?.reason ?? "GI exact fractional source primary skipped while profile cold")
                : g.receiverCurrent === undefined
                  ? "GI current receiver resources unavailable"
                  : "screen probes not encoded with active current world";
          receipt.produce(
            "gi",
            command,
            [g.diffuse, g.visibility, g.identity, g.octFiltered, g.probeGeometry, g.envDiffuse, g.envVisibility],
            giProduced,
            giReason,
            giQualification
          );
          if (giProduced && receipt.wants("gi")) {
            const sourceExactGpu = frame.secondaryTransport?.consumeSourceExactQualification(command) ?? null;
            if (sourceExactGpu !== null) {
              receipt.qualifyGpu(
                "gi",
                command,
                sourceExactGpu,
                "GI exact fractional source transport left unresolved or overflowed hits"
              );
            }
          }
          if (wq) {
            receipt.consume(
              "world",
              "gi",
              command,
              [wq],
              encodedGi && g.active && worldValid
            );
          }
        }
      })
    );
    gi.read(identity);
    if(causticWorldReady!==undefined)gi.read(causticWorldReady);
    if(previousIdentity!==undefined){gi.read(previousIdentity);gi.read(instanceRevs);}
    gi.read(windField);
    gi.read(gpuPreviousExposure);
    gi.read(gpuPriorExposure);
    for (const id of [vsmAtlasDepth, vsmSamplingConstants, finalLighting, surfaceWeatherUniform, precipitationOcclusionPacked]) {
      if (id !== undefined && id !== null) {
        gi.read(id);
      }
    }
    for (const id of [result.frame.depth, builtHzb, deferredGbufToken, ...vtResources]) {
      if (id !== undefined && id !== null) {
        gi.read(id);
      }
    }
    if (vtFeedback !== undefined) {
      vtFeedback = gi.write(vtFeedback);
    }
    giField = gi.write(
      graph.import_resource(
        "GI/indirect diffuse D",
        { kind: "imported" },
        bind("gi-diffuse", (bindings) => bindings.gi!.diffuse)
      )
    );
    giVisibility = gi.write(
      graph.import_resource(
        "GI/sky visibility",
        { kind: "imported" },
        bind("gi-visibility", (bindings) => bindings.gi!.visibility)
      )
    );
    giMeta = gi.write(
      graph.import_resource(
        "GI/probe metadata",
        { kind: "imported" },
        bind("gi-identity", (bindings) => bindings.gi!.identity)
      )
    );
    giOctFiltered = gi.write(
      graph.import_resource(
        "GI/probe octahedral filtered",
        { kind: "imported" },
        bind("gi-oct-filtered", (bindings) => bindings.gi!.octFiltered)
      )
    );
    giProbeGeom = gi.write(
      graph.import_resource(
        "GI/probe geometry",
        { kind: "imported" },
        bind("gi-probe-geom", (bindings) => bindings.gi!.probeGeometry)
      )
    );
    giEnvDiffuse = gi.write(
      graph.import_resource(
        "GI/probe env diffuse SH0",
        { kind: "imported" },
        bind("gi-env-diffuse", (bindings) => bindings.gi!.envDiffuse)
      )
    );
    giEnvVisibility = gi.write(
      graph.import_resource(
        "GI/probe env visibility SH1",
        { kind: "imported" },
        bind("gi-env-visibility", (bindings) => bindings.gi!.envVisibility)
      )
    );
  }
  // Order Fog/Froxel after GI/World so SHaRC 2.0 indirect bounce & World SDF reads always see same-frame
  // invalidation and updates (0-frame lightning extinction, zero 1-frame stale SHaRC bounce leak into Froxel EMA).
  if (request.fog && request.physicalEnvironment && fogParamsResource !== undefined && fogIntegratedResource !== undefined) {
    const fogNode = graph.add(
      "Fog/Froxel volumetric integration",
      bind("fog-frame", (bindings) => ({ bindings })),
      (data, resources, context) => {
        const f = data.bindings;
        if (!f.fog || !f.fogOwner || !f.environment) {
          return;
        }
        const command = context.encoder as GPUCommandContext;
        const hzbRes =
          builtHzb !== undefined
            ? (resources.get(builtHzb) as GPUTexture & { gpu_texture?: GPUTexture })
            : null;
        const shvView = f.sharedShadowVolumeOwner?.currentView ?? null;
        const shvParams = f.sharedShadowVolumeOwner?.paramsBuffer ?? null;
        const giWf = f.gi?.owner.reflectionWorldFallback ?? null;
        const giCoupling =
          giWf !== null && f.environment.ibl !== null
            ? {
                coarseTable: giWf.worldSdf.tracingResources.coarseTable,
                coarseAtlasView: giWf.worldSdf.tracingResources.coarseAtlasView,
                window: giWf.worldSdf.tracingResources.window,
                sharcKeys: giWf.surfaceCache.lookupResources.keys,
                sharcLife: giWf.surfaceCache.lookupResources.life,
                sharcGeometry: giWf.surfaceCache.lookupResources.geometry,
                sharcMaterial: giWf.surfaceCache.lookupResources.material,
                sharcIndirect: giWf.surfaceCache.lookupResources.indirect,
                sharcLocal: giWf.surfaceCache.lookupResources.local,
                sharcSun: giWf.surfaceCache.lookupResources.sun,
                sharcWorldUniform: giWf.surfaceCache.lookupResources.worldUniform,
                skyCloudShBuffer: f.environment.ibl.shBuffer
              }
            : undefined;
        let encodeShadowCwbvhGroup: ((layout: GPUBindGroupLayout) => GPUBindGroup | null) | undefined;
        let fogAlphaResolve:
          | {
              readonly shadowQuery: NonNullable<ReturnType<typeof resolveInlineQuery>>;
              readonly coverageMaterials: ReturnType<typeof resolveCoverageMaterials>;
              readonly hasMaskedMaterials: boolean;
              readonly shadowOptics?: GPUBuffer;
            }
          | undefined;
        if (giCoupling === undefined) {
          const shadowQuery = resolveInlineQuery(f);
          if (shadowQuery !== null) {
            const optics = f.worldQuery?.shadowOpticsBuffer ?? undefined;
            encodeShadowCwbvhGroup = (layout: GPUBindGroupLayout) =>
              shadowQuery.encodeInlineCore8ShadowGroup(command, layout, { optics });
            fogAlphaResolve = {
              shadowQuery,
              coverageMaterials: resolveCoverageMaterials(f),
              hasMaskedMaterials: f.runtime.nativeMaterials?.hasMask === true,
              shadowOptics: optics
            };
          }
        }
        const opticalFogRoute = f.fogOwner.encode(
          command,
          f.fog,
          f.environment,
          f.localLightWork,
          vsmAtlasDepth !== null && vsmSamplingConstants !== null
            ? {
                constants: resources.get(vsmSamplingConstants) as GPUBuffer,
                descriptors: {
                  buffer: resources.get(finalLighting!) as GPUBuffer,
                  offset: f.finalPixelLighting!.plan.descriptorOffset,
                  size: f.finalPixelLighting!.plan.descriptorBytes
                },
                atlas: resolveTextureView(resources.get(vsmAtlasDepth)),
                sampler: owners.surface.neutralLightingEntries.find((e) => e.binding === 16)!
                  .resource as GPUSampler
              }
            : undefined,
          hzbRes ? (hzbRes.gpu_texture ?? hzbRes) : null,
          shvView !== null && shvParams !== null ? { view: shvView, params: shvParams } : undefined,
          giCoupling,
          encodeShadowCwbvhGroup,
          fogAlphaResolve
        );
        const receipt = f.startupOpticalReceipt;
        if (receipt) {
          receipt.produce("fog", command, [f.fog.parametersBuffer, f.fog.integratedView,...(f.fog.rgbExtinction?[f.fog.integratedTransmittanceView!]:[])], f.fog.enabled && (!f.fog.froxelEnabled || opticalFogRoute !== null), "requested froxel integration not encoded");
          if (f.worldQuery) receipt.consume("world", "fog", command, [f.worldQuery],
            opticalFogRoute === "gi" ? f.gi?.input.worldQuery === f.worldQuery && f.gi.active :
            opticalFogRoute === "inline" ? f.worldQuery.inlineQuery !== null :
            opticalFogRoute === "shared" && receipt.sharedShadowReady, "world fog route not qualified");
        }
      }
    );
    if (giField !== undefined) {
      fogNode.read(giField);
    }
    if (vtFeedback !== undefined) {
      vtFeedback = fogNode.write(vtFeedback);
    }
    if (sharedShadowVolumeToken !== undefined) {
      fogNode.read(sharedShadowVolumeToken);
    }
    if (builtHzb !== undefined) {
      fogNode.read(builtHzb);
    }
    if (clusters) {
      fogNode.read(clusters.parameters);
      fogNode.read(clusters.data);
      fogNode.read(clusters.lookup);
    }
    if (finalLighting !== undefined) {
      fogNode.read(finalLighting);
    }
    if (vsmAtlasDepth !== null) {
      fogNode.read(vsmAtlasDepth);
    }
    if (vsmSamplingConstants !== null) {
      fogNode.read(vsmSamplingConstants);
    }
    fogNode.read(cameraBuffer);
    fogNode.read(fogParamsResource);
    if (fogVolumesResource !== undefined) {
      fogNode.read(fogVolumesResource);
    }
    if (opticalSkyIrradiance !== undefined) {
      fogNode.read(opticalSkyIrradiance);
    }
    fogIntegratedResource = fogNode.write(fogIntegratedResource);
    if(fogRgbIntegrated!==undefined)fogRgbIntegrated=fogNode.write(fogRgbIntegrated);
    if(fogRgbExtinction!==undefined)fogRgbExtinction=fogNode.write(fogRgbExtinction);
    if(fogDirectionalIncident!==undefined)fogDirectionalIncident=fogNode.write(fogDirectionalIncident);
  }
  if (request.hasGroundCover && owners.groundCover !== undefined) {
    const gcOwner = owners.groundCover;
    const gcVisNode = graph.withStage("surface", "GroundCoverVisibility", () =>
      graph.add("Foliage/ground cover scatter and visibility", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const command = context.encoder as GPUCommandContext;
        const scene = frame.view.environment.scene;
        const surface = scene.groundCoverSurface;
        if (!surface) return;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const gpuCam = frame.view.camera;
        const camWorld = frame.camera.worldMatrix;
        const prevCam = frame.temporalSeed.previousCamera;
        const windSnap = scene.wind.snapshot();
        gcOwner.encodeScatter(command.gpu_encoder, {
          viewProjection: gpuCam.viewProjectionMatrix,
          cameraPosition: [camWorld[12]!, camWorld[13]!, camWorld[14]!],
          surface,
          layers: scene.groundCoverLayers,
          maxInstances: scene.groundCoverMaxInstances,
          windMaxDisplacement:
            windSnap.speed > 0 || windSnap.gust > 0 ? windSnap.maxDisplacement : 0
        });
        gcOwner.encodeVisibility(command.gpu_encoder, {
          width: request.internalWidth,
          height: request.internalHeight,
          viewMatrix: frame.camera.viewMatrix,
          projectionMatrix: gpuCam.projectionMatrix,
          viewProjection: gpuCam.viewProjectionMatrix,
          inverseViewProjection: gpuCam.view_projection_matrix_inverse,
          previousView: prevCam.view,
          previousProjection: prevCam.projection,
          cameraPosition: [camWorld[12]!, camWorld[13]!, camWorld[14]!],
          hasPreviousCamera: frame.temporalSeed.frame.previousValid,
          surface,
          preExposure: resources.get(gpuPreviousExposure) as GPUBuffer,
          wind: frame.view.globalWind.bindings,
          sourceDepth: texture(result.frame.depth),
          depthTarget: texture(groundCoverDepth!),
          visibilityTarget: texture(groundCoverVis!)
        });
      })
    );
    gcVisNode.read(cameraBuffer);
    gcVisNode.read(windField);
    gcVisNode.read(result.frame.depth);
    gcVisNode.read(gpuPreviousExposure);
    groundCoverDepth = gcVisNode.create("Foliage/ground cover depth", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "depth32float",
      domain: "internal-full",
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC
    });
    groundCoverVis = gcVisNode.create("Foliage/ground cover visibility", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "r32uint",
      domain: "internal-full",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
  }
  if (usesDeferred && request.hasSunShadow && owners.sunShadow !== undefined) {
    const sunOwner = owners.sunShadow;
    // Card H2 Guardrail #2: explicitly read groundCoverDepth ?? result.frame.depth so 215k uninstanced
    // grass blades receive 0-25 cm contact + 0.25-45 m CWBVH-8/VSM hybrid shadows.
    const sunInputDepth = groundCoverDepth ?? result.frame.depth;
    const sunNode = graph.withStage("surface", "SunShadow", () =>
      graph.add("SunShadow/V2-H2-Ultra hybrid", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const command = context.encoder as GPUCommandContext;
        const scene = frame.view.environment.scene;
        const surfaceInputs = owners.surface.activeSunShadowSurfaceInputs;
        if (surfaceInputs === null) {
          return;
        }
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const vsmActive = vsmSamplingConstants !== null && vsmAtlasDepth !== null;
        const lightingEntries: GPUBindGroupEntry[] = [
          { binding: 4, resource: { buffer: surfaceInputs.shadingView } },
          ...nativeSurfacePhysicalSunEntries({ parameters: frame.environment!.parameters })
        ];
        if (vsmActive) {
          const sampler16 = owners.surface.neutralLightingEntries.find((e) => e.binding === 16)!;
          lightingEntries.push(
            { binding: 2, resource: { buffer: resources.get(clusters!.lookup) as GPUBuffer } },
            { binding: 8, resource: { buffer: resources.get(vsmSamplingConstants!) as GPUBuffer } },
            { binding: 9, resource: { buffer: resources.get(lightingRanges!) as GPUBuffer } },
            { binding: 10, resource: resolveTextureView(resources.get(vsmAtlasDepth!)) },
            sampler16
          );
        }
        let sunDir: [number, number, number] = [0.39036, 0.89225, 0.22306];
        if (frame.environment !== null) {
          const s = scene.physical_environment.sunDirectionWorld;
          sunDir = [s[0], s[1], s[2]];
        } else {
          for (const light of scene.lights.elements) {
            if ((light as DirectionalLight).isDirectionalLight === true) {
              const fwd = light.forward;
              const len = Math.hypot(fwd.x, fwd.y, fwd.z);
              if (len > 1e-6) {
                sunDir = [-fwd.x / len, -fwd.y / len, -fwd.z / len];
              }
              break;
            }
          }
        }
        const vsmSettings = frame.vsmFrame?.settings;
        const vsmFilter = vsmSettings?.filterMode ?? "stable-pcf";
        const vsmDebugActive = vsmActive && (vsmSettings?.debugView ?? "none") !== "none";
        const tanSunAngularRadius = sceneSunTanAngularRadius(frame);
        const p5 = frame.view.gpu_camera_state.projectionMatrix[5] ?? 1.732;
        const tanHalfFovY = Math.abs(p5) > 1e-4 ? 1.0 / Math.abs(p5) : 0.577;
        const pxSizePerMeter = (2.0 * tanHalfFovY) / Math.max(1, request.internalHeight);
        const cs = scene.contactShadows;
        const contactEnabled = cs.enabled !== false;
        const contactThicknessM = cs.surfaceThickness > 0.004 ? cs.surfaceThickness : 0.035;
        const receipt = frame.startupOpticalReceipt;
        const shadowOutput = texture(sunShadowMask!);
        const encoded = sunOwner.encode(command, {
          startupWorldReceipt: receipt?.wants("world") && frame.worldQuery ? (usedWorld) => receipt.consume("world", "sun", command, [frame.worldQuery!], usedWorld) : undefined,
          startupSunQualification:receipt?.wants("sunShadow")?qualified=>receipt.qualifyGpu("sunShadow",command,qualified,"actual visibility remains unresolved"):undefined,
          width: request.internalWidth,
          height: request.internalHeight,
          settings: surfaceInputs.settings,
          lightingEntries,
          contactDepthTexture: texture(sunInputDepth),
          previousDepthTexture: frame.previousDepth?.gpu_texture ?? null,
          currentIdentityTexture: texture(identity),
          previousIdentityTexture: previousIdentity !== undefined ? texture(previousIdentity) : null,
          sourceInstancesBuffer: resources.get(instances) as GPUBuffer,
          deferredRt2View: surfaceInputs.rt2View,
          independentSourceLobes: frame.runtime.nativeMaterials?.hasDeferredIndependent === true ? surfaceInputs.reflectionLobesView : null,
          outputTexture: shadowOutput,
          vsmActive,
          vsmFilter,
          vsmDebugActive,
          vsmCullAux: frame.vsm?.vsmCullAux ?? null,
          sunDirectionToLight: sunDir,
          tanSunAngularRadius,
          pxSizePerMeter,
          frameIndex: frame.aoSampleIndex,
          temporalSeedView: resources.get(seedView) as GPUBuffer,
          temporalReset: frame.restirReset === true,
          temporalJitter: frame.frameJitter ?? [0, 0],
          contactEnabled,
          contactThicknessM,
          wpoActive: Boolean(frame.vsmWpo?.enabled),
          wpoDisableDistanceM: frame.vsmWpo?.disableDistance ?? 0,
          shadowQuery: resolveInlineQuery(frame),
          broadUncertainRisk:captureSceneFieldCandidate()?frame.worldQuery?.owner.prepareCurrentRisk(command)??null:null,
          transparentCasterBounds: frame.transparentCasterBounds ?? null,
          viewProjectionMatrix: frame.view.gpu_camera_state.viewProjectionMatrix,
          unjitteredViewProjMatrix: frame.unjitteredViewProj ?? frame.view.gpu_camera_state.viewProjectionMatrix,
          maxVisibleReceiverDistM: frame.maxVisibleReceiverDistM,
          hasGroundCover: groundCoverDepth !== undefined,
          nativeReceiverDepthTexture:groundCoverDepth!==undefined?texture(result.frame.depth):null,
          hasMovingInstances: frame.hasMovingInstances === true,
          movingCasterBounds: frame.movingCasterBounds ?? null
        });
        receipt?.produce("sunShadow", command, [shadowOutput], encoded, "sun visibility pipeline did not encode");
      })
    );
    for (const id of [
      sunInputDepth,
      ...(groundCoverDepth!==undefined?[result.frame.depth]:[]),
      identity,
      previousIdentity,
      instances,
      deferredGbufToken,
      cameraBuffer,
      seedView,
      vsmSamplingConstants,
      vsmAtlasDepth,
      vsmContentVersion,
      clusters?.lookup,
      finalLighting,
      lightingRanges,
      physicalEnvironmentSun,
      giField
    ]) {
      if (id !== undefined && id !== null) {
        sunNode.read(id);
      }
    }
    sunShadowMask = sunNode.create("SunShadow/V2-H2-Ultra mask", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "rgba8unorm",
      domain: "internal-full",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
  }

  // Same dependency contract for early deferred lighting and final composition.
  // Only the actual source owner can obtain the extra graph source resources.
  const separateSceneDirect =
    sceneLightingField &&
    usesDeferred &&
    (reflectionsActive || frameHasRefractiveTransmission(request));
  const nativeDirectGraph=nativeSceneDirectGraphBinding(result.frame.visibilityKey,instances,fogParamsResource);
  const deferredLightingReads=()=>[
    deferredGbufToken,cameraBuffer,result.frame.depth,builtHzb,gpuPreviousExposure,
    lightRecords,clusters?.parameters,clusters?.lookup,clusters?.data,
    surfaceEnvironment?.diffuse,surfaceEnvironment?.specular,surfaceEnvironment?.dfg,
    sunShadowMask,vsmSamplingConstants,vsmAtlasDepth,vsmContentVersion,finalLighting,lightingRanges,
    giField,giVisibility,giMeta,giOctFiltered,giProbeGeom,giEnvDiffuse,giEnvVisibility,
    physicalEnvironmentSun,atmosphereEnvironment,cloudProducts?.parameters,seedView,identity
  ];
  const declareDeferredLightingReads=(pass:{read(id:ResourceId):unknown},ownsSource:boolean)=>{
    for(const id of deferredLightingReads())if(id!==undefined&&id!==null)pass.read(id);
    nativeDirectGraph.declare(pass,ownsSource);
  };
  const deferredResolveInput = (
    frame:SceneFrameBindings,
    resources:{get(id:ResourceId):unknown},
    command:GPUCommandContext,
    reflectionResolved:NativeSurfaceDeferredResolveInput["reflectionResolved"]|undefined,
    ownsSource:boolean
  ):NativeSurfaceDeferredResolveInput => {
    const texture = (id:ResourceId):GPUTexture => {
      const value=resources.get(id) as GPUTexture & {gpu_texture?:GPUTexture};
      return value.gpu_texture??value;
    };
    const entries=nativeLightingEntries(frame,resources,{includeAo:true});
    appendLateResolveLightingEntries(frame,resources,entries,false);
    const shared=ownsSource?frame.gi?.owner.currentSceneFieldPrimaryDirect(command,frame.view.environment.lights.publicationRevision):null;
    const sourceQuery=frame.worldQuery?.query;
    const source=sourceQuery&&frame.worldQuery?.epochsConsistent&&frame.worldQuery.command===command?
      {ordinals:sourceQuery.physicalOrdinalBuffer}:null;
    const scenePrimaryDirect=nativeDirectGraph.resolve(resources,ownsSource,shared,source);
    return {
          lightingEntries: entries,
          depthPyramid: builtHzb !== undefined ? texture(builtHzb) : undefined,
          sunShadowMask: sunShadowMask !== undefined ? texture(sunShadowMask) : undefined,
          hasActiveSunShadows: sunShadowMask !== undefined,
          hasActiveLocalLightWork:
            frame.view.environment.lights.activeLocalLightIds.length > 0 ||
            frame.view.environment.lights.directionalLights.count > 0,
          hasActiveLocalShadows: Boolean(frame.localVsm?.active),
          hasActiveLocalContactShadows: false,
          hasIndependentSourceClosures: frame.runtime.nativeMaterials?.hasDeferredIndependent === true,
          independentSourceShadowsRequired: frame.independentSourceShadowsRequired,
          hasAuthoredSourceRadiometry: frame.view.environment.lights.hasAuthoredSourceRadiometry,
          authoredSourceShadowsRequired: frame.authoredSourceShadowsRequired,
          hasShadowedRectAreaLights: frame.view.environment.lights.hasShadowedRectAreaLights,
          hasShadowedSpotCoverageRisk: frame.view.environment.lights.hasArmedShadowedSpotSources,
          hasUnshadowedRectAreaLights: frame.view.environment.lights.hasUnshadowedRectAreaLights,
          hasPunctualLocalLights: frame.view.environment.lights.hasPunctualLocalLights,
          activeShadowedRectAreaLightCount: frame.view.environment.lights.activeShadowedRectAreaLightCount,
          hasDirectionalLights: frame.view.environment.lights.directionalLights.count > 0,
          admittedLocalLightCount: frame.view.environment.lights.activeLocalLightIds.length,
          localLightsOverlapTransparentCasters: frame.localLightsOverlapTransparentCasters ?? false,
          hasMovingInstances: frame.hasMovingInstances === true,
          autoExposureEnabled: frame.autoExposureEnabled === true,
          preExposure: frame.autoExposureEnabled === true ? undefined : frame.preExposure.multiplier,
          cameraUnjitteredViewProj: frame.unjitteredViewProj ?? frame.view.gpu_camera_state.viewProjectionMatrix,
          lightRevision: frame.lightingLightRevision,
          lightTopologyRevision: frame.lightingTopologyRevision,
          restirReset: frame.restirReset,
          frameIndex: frame.aoSampleIndex,
          temporalSeedView: resources.get(seedView) as GPUBuffer,
          temporalIdentity: texture(identity),
          temporalJitter: frame.frameJitter ?? [0, 0],
          previousDepth: frame.previousDepth?.gpu_texture,
          shadowQuery: resolveInlineQuery(frame),
          command,
          reflectionResolved,
          hasActiveGlobalIllumination: Boolean(frame.gi?.active),
          scenePrimaryDirect,
          giOctFiltered:
            frame.gi?.active && giOctFiltered !== undefined ? texture(giOctFiltered) : undefined,
          giProbeGeometry:
            frame.gi?.active && giProbeGeom !== undefined
              ? (resources.get(giProbeGeom) as GPUBuffer)
              : undefined,
          giEnvDiffuse:
            frame.gi?.active && giEnvDiffuse !== undefined ? texture(giEnvDiffuse) : undefined,
          giEnvVisibility:
            frame.gi?.active && giEnvVisibility !== undefined ? texture(giEnvVisibility) : undefined,
          giReceiverCurrent: frame.gi?.active ? frame.gi.receiverCurrent : undefined,
          vbaoParams:
            request.aoProfile === "off"
              ? undefined
              : {
                  width: request.internalWidth,
                  height: request.internalHeight,
                  projection: frame.view.gpu_camera_state.projectionMatrix,
                  viewMatrix: frame.camera.viewMatrix,
                  radiusMeters: frame.ambientOcclusion.radiusMeters,
                  metersPerWorldUnit: frame.ambientOcclusion.metersPerWorldUnit,
                  strength: frame.ambientOcclusion.strength,
                  finalValuePower: frame.ambientOcclusion.finalValuePower,
                  noiseIndex: vbaoNoiseIndex(
                    frame.aoSampleIndex,
                    temporalAoConsumer,
                    frame.ambientOcclusion.mode
                  ),
                  giActive: request.globalIllumination !== undefined,
                  mode: frame.ambientOcclusion.mode
                }
        };
  };
  let visibleIncidentToken:ResourceId|undefined;
  if(separateSceneDirect){
    visibleIncidentToken=graph.import_resource("NativeSurface/current scene direct injection", {kind:"imported"},
      bind("native-scene-direct-injection-owner",()=>owners.surface));
    const incidentNode=graph.withStage("surface","NativeSceneDirectInjection",()=>
      graph.add("NativeSurface/current direct source insertion",nativeFrame,(data,resources,context)=>{
        if(!captureSceneFieldCandidate())return;
        const command=context.encoder as GPUCommandContext;
        owners.surface.encodeDeferredIncident(command.gpu_encoder,deferredResolveInput(data.bindings,resources,command,undefined,true));
      })
    );
    declareDeferredLightingReads(incidentNode,true);
    incidentNode.read(visibleIncidentToken);visibleIncidentToken=incidentNode.write(visibleIncidentToken);
  }

  // Wave 3 Unified Single-Lobe Half-Res Hybrid Reflections (`Refl/Trace` + `Refl/Denoise`, 2 Pass Scopes):
  // consumes the current same-command surface incidence before the sole HDR composition.
  if (reflectionsActive) {
    reflectionState = graph.import_resource(
      "Refl/single-lobe history",
      { kind: "imported" },
      bind("sssr-owner-history", (bindings) => bindings.reflections!)
    );
    const reflectionPass = graph.withStage("sssr", "SSSR", () =>
      graph.add(
        "Refl/unified half-res reflections",
        bind("sssr-frame", (bindings) => ({ bindings })),
        (data, resources, context) => {
          const frame = data.bindings;
          const owner = frame.reflections!;
          const mrt = owners.surface.preparedDeferredMrt!;
          const texture = (id: ResourceId): GPUTexture => {
            const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
            return value.gpu_texture ?? value;
          };
          const camera = frame.view.gpu_camera_state;
          const diagnostic =
            reflectionDiagnostic < 0
              ? undefined
              : {
                  mode: sssrDiagnosticMode(request.debugView)!,
                  buffer: resources.get(reflectionDiagnostic) as GPUBuffer
                };
          const prevLitSnap = frame.prevLit!.snapshot(
            frame.frameIndex,
            frame.reflectionReset,
            frame.view.width,
            frame.view.height
          );
          if (
            !owner.prepare({
              allowCoat: request.reflectionProfile === "base-coat",
              secondaryExact:true,
              secondaryReceiverBound:capacity=>boundSecondaryReceivers(frame.runtime,
                frame.job.prepared.execution.graphics.gpu_scene_if_created,
                camera.viewProjectionMatrix,capacity,Boolean(request.hasGroundCover||request.hasImpostors||surfaceWeatherUniform!==undefined),frame.frameIndex,frame.instanceRevision),
              primaryReceiverBound:(capacity,maxAlpha)=>boundPrimaryReflectionReceivers(frame.runtime,
                frame.job.prepared.execution.graphics.gpu_scene_if_created,camera.viewProjectionMatrix,capacity,maxAlpha,
                Boolean(request.hasGroundCover||request.hasImpostors||surfaceWeatherUniform!==undefined),frame.frameIndex,frame.instanceRevision),
              width: frame.view.width,
              height: frame.view.height,
              gbufRt0: mrt.rt0,
              gbufRt1: mrt.rt1,
              primaryVisibilityKey:texture(result.frame.visibilityKey),
              primaryDescriptorHeap:nativeWinnerGeometry(frame.job.prepared.execution,frame.runtime).residentClusters,
              gbufRt2: mrt.rt2,
              gbufReflectionLobes: mrt.reflectionLobes,
              gbufFrameIndex: frame.frameIndex,
              depth: texture(result.frame.depth),
              previousDepth: frame.previousDepth?.gpu_texture,
              nearestDepth: texture(builtHzb!),
              prevLit: prevLitSnap,
              atmosphere:request.environmentSource==="physical"||frame.fog?.enabled===true?frame.environment:null,
              environmentSpecular:
                frame.environment?.ibl?.views.specular ??
                frame.view.environment.lights.authoredIbl.views.specular ??
                null,
              fog: frame.fog ?? null,
              gi:
                frame.gi && frame.gi.active && giOctFiltered !== undefined && giProbeGeom !== undefined
                  ? {
                      octFiltered: texture(giOctFiltered),
                      probeGeometry: resources.get(giProbeGeom) as GPUBuffer,
                      worldFallback: frame.gi.owner.reflectionWorldFallback
                        ? {
                            ...frame.gi.owner.reflectionWorldFallback,
                            shadowQuery: resolveInlineQuery(frame),
                            physical: frame.gi.input.physical,
                            authoredEnvironment: frame.gi.input.authoredEnvironment
                          }
                        : null
                    }
                  : null,
              secondaryTransport:
                frame.secondaryTransport && frame.worldQuery
                  ? {
                      owner: frame.secondaryTransport,
                      worldQuery: frame.worldQuery,
                      lights: frame.view.environment.lights,
                      currentAuthoredOpticalContent:
                        frame.runtime.nativeMaterials?.currentAuthoredOpticalContent === true,
                      allowPhysicalChart:
                        captureAmortizationOff("candidate.transport-physical-chart") &&
                        (frame.startupOpticalQualificationRequired !== true ||
                          frame.startupOrdinaryOpticalDomains?.reflection === true),
                      physicalChartCache:
                        frame.gi?.owner.currentPhysicalChartResources(
                          context.encoder as GPUCommandContext
                        ) ?? null,
                      lightingField: currentSceneLightingFromGraph(sceneLightingField)
                        ? (frame.gi?.owner.currentLightingFieldResources(
                            context.encoder as GPUCommandContext
                          ) ?? null)
                        : null,
                      visibleLighting: null,
                      broadWorld:
                        frame.gi?.owner.currentBroadTraceWorld(
                          context.encoder as GPUCommandContext
                        ) ?? null,
                      broadUncertainRisk:
                        frame.gi?.owner.currentBroadUncertainRisk(
                          context.encoder as GPUCommandContext
                        ) ?? undefined,
                      allSceneBounds:
                        frame.gi?.owner.currentAllSceneBounds(
                          context.encoder as GPUCommandContext
                        ) ?? undefined,
                      lightGrid: frame.gi?.owner.currentLocalLightGrid ?? null,
                      visibilityEnabled: frame.forwardVisibilityEnabled !== false,
                      frameIndex: frame.frameIndex,
                      mediumBounds: frame.secondaryMediumBounds,
                      sourceEnvironment: secondaryEnvironmentFor(frame, request.environmentSource),
                      referenceCamera: [
                        frame.camera.worldMatrix[12]!,
                        frame.camera.worldMatrix[13]!,
                        frame.camera.worldMatrix[14]!
                      ] as const
                    }
                  : undefined,
              worldQuery: (() => {
                const wq = frame.worldQuery;
                if (!wq || !wq.inlineQuery) {
                  return null;
                }
                const pe = frame.view.environment.scene.physical_environment;
                const sunDir = pe.sunDirectionWorld;
                const sunLen = Math.hypot(sunDir[0]!, sunDir[1]!, sunDir[2]!) || 1;
                const sunDirNorm: readonly [number, number, number] = [
                  sunDir[0]! / sunLen,
                  sunDir[1]! / sunLen,
                  sunDir[2]! / sunLen
                ];
                const sunIrr: readonly [number, number, number] = !pe.solarEnabled
                  ? [0, 0, 0]
                  : pe.source === "physical"
                    ? physicalGroundSunIrradiance(pe.sunIrradiance, sunDirNorm[1])
                    : [pe.sunIrradiance[0]!, pe.sunIrradiance[1]!, pe.sunIrradiance[2]!];
                return {
                  shadowQuery: wq.inlineQuery,
                  leaseSerial:wq.epochs.leaseSerial,
                  materials: wq.fullMaterials?.materials ?? null,
                  acquireVtQueryFeedback: wq.fullMaterials?.acquireVtQueryFeedback,
                  sunDirection: sunDirNorm,
                  sunIrradiance: sunIrr,
                  cameraPosition: [
                    frame.camera.worldMatrix[12]!,
                    frame.camera.worldMatrix[13]!,
                    frame.camera.worldMatrix[14]!
                  ] as const,
                  physical: request.environmentSource==="physical"?frame.environment:null,
                  authoredEnvironment:
                    pe.source === "authored" ? frame.view.environment.lights.authoredIbl.views.radiance : null,
                  expectSurfaceCache: Boolean(frame.gi)
                };
              })(),
              seed: texture(seed),
              identity: texture(identity),
              previousIdentity: texture(previousIdentity!),
              seedView: resources.get(seedView) as GPUBuffer,
              instanceRevs: resources.get(instanceRevs) as GPUBuffer,
              sourceInstances: resources.get(instances) as GPUBuffer,
              currentExposure: resources.get(gpuPreviousExposure) as GPUBuffer,
              previousExposure: resources.get(gpuPriorExposure) as GPUBuffer,
              camera: {
                projection: camera.projectionMatrix,
                inverseProjection: camera.projection_matrix_inverse,
                view: frame.camera.viewMatrix,
                inverseView: camera.view_matrix_inverse,
                viewProjection: camera.viewProjectionMatrix,
                inverseViewProjection: camera.view_projection_matrix_inverse
              },
              settings: frame.screenSpaceReflections,
              reset: frame.reflectionReset,
              diagnostic,
              capture:
                reflectionCapture < 0
                  ? undefined
                  : {
                      texture: texture(reflectionCapture),
                      mode: sssrSignalCaptureMode(request.debugView)!
                    }
            })
          ) {
            throw new Error("Unified Reflections extent admission changed after frame preflight");
          }
          const command = context.encoder as GPUCommandContext;
          owner.attach(command);
          const optical = owner.encode(command.gpu_encoder);
          const receipt = frame.startupOpticalReceipt;
          if (receipt) {
            const resolved = owner.frame.resolved;
            const reflTask = frame.secondaryTransport?.lastDomainReceipts.get("reflection");
            const curReflTask = reflTask?.commandId === command.id ? reflTask : undefined;
            const reflUnsupported = curReflTask?.taskState === "unsupported-capability";
            const reflInvalid = curReflTask?.taskState === "invalid-input";
            const routeValid =
              (!frame.worldQuery?.demand.reflections ||
                (optical.opticalCore8Required
                  ? optical.opticalWorldRoute === "cwbvh"
                  : optical.opticalWorldRoute === "sdf")) &&
              (!optical.opticalSurfaceCacheRequired || optical.opticalSurfaceCache === true);
            const valid = routeValid && !reflUnsupported && !reflInvalid;
            const reflQual = reflInvalid
              ? "invalid"
              : reflUnsupported
                ? "unsupported"
                : valid
                  ? "exact-complete"
                  : "pending";
            receipt.produce(
              "reflection",
              command,
              [resolved.radiance, resolved.virtualMotion, resolved.statistics, resolved.secondaryBase, resolved.frameTag ?? 0],
              valid,
              curReflTask?.reason ?? "requested world-reflection route not encoded",
              reflQual
            );
            if (receipt.wants("reflection") && !reflUnsupported && !reflInvalid) {
              const pending = owner.lastOpticalPendingBuffer;
              const qualified =
                pending && pending.byteOffset + 36 <= pending.buffer.size
                  ? readQualifiedCounterSlices(command, "Startup reflection GPU qualification", [
                      { source: pending.buffer, offset: REFL_WORLD_WORK_COUNT_OFFSET, wordCount: 1 },
                      { source: pending.buffer, offset: pending.byteOffset, wordCount: 9 }
                    ]).then((words) => {
                      if (!words || words.length < 10) {
                        frame.secondaryTransport?.resolveDomainGpuQualification(
                          command,
                          "reflection",
                          false,
                          { reason: "reflection GPU counter readback unavailable" }
                        );
                        return false;
                      }
                      const actualWorldRays = words[0]!;
                      const totalUnfinished = words[1]!;
                      const tailDebt = words[2]!;
                      const retainedOverflow = words[3]!;
                      const provisionalRays=words[5]!;
                      const legacyScreenSource=words[6]!;
                      const spatialSuppressed=words[7]!;
                      const spatialReconstructed=words[8]!;
                      const spatialRepairRequested=words[9]!;
                      const spatialClosed=spatialSuppressed===spatialReconstructed+spatialRepairRequested;
                      // A reconstructed signal is a real current receiver
                      // product, not an extra traced ray or an exact endpoint.
                      const actualRays=actualWorldRays+spatialReconstructed;
                      const continuationRays = Math.min(totalUnfinished, tailDebt);
                      const pendingRays =
                        Math.max(0, totalUnfinished - continuationRays) +
                        Math.max(0, retainedOverflow - totalUnfinished)+Math.max(0,spatialSuppressed-spatialReconstructed-spatialRepairRequested);
                      const completedRays = Math.max(0, actualWorldRays - totalUnfinished)+spatialReconstructed;
                      const reconstructed=spatialClosed&&totalUnfinished===0&&tailDebt===0&&retainedOverflow===0&&(provisionalRays>0||legacyScreenSource>0||spatialReconstructed>0)&&provisionalRays<=actualWorldRays;
                      const ok = spatialClosed&&totalUnfinished === 0 && tailDebt === 0 && retainedOverflow === 0 && provisionalRays===0&&legacyScreenSource===0&&spatialReconstructed===0;
                      const reason = ok
                        ? null
                        : !spatialClosed?"current adaptive reflection receiver/reconstruction/fallback ownership did not close":reconstructed?(legacyScreenSource>0?"legacy camera-screen source remains unqualified":spatialReconstructed>0?"actual same-frame stratum reconstruction awaits physical qualification":"actual current chart optical estimate awaits physical qualification"):continuationRays > 0 && pendingRays === 0
                          ? "reflection continuation rays survived service wave envelope"
                          : "actual reflection source/visibility/medium support pending";
                      frame.secondaryTransport?.resolveDomainGpuQualification(
                        command,
                        "reflection",
                        ok,
                        {
                          gpuActualWorkCount: actualRays,
                          gpuCompletedCount: completedRays,
                          gpuPendingCount: pendingRays,
                          gpuContinuationCount: continuationRays,
                          terminalQualification:
                            actualRays === 0
                              ? SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO
                              : SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE,
                          reason
                        }
                      );
                      return ok ? {ok:true,actualDemand:actualRays>0} : { ok: false, failureQualification: reconstructed?"provisional-approx" as const:"pending" as const, reason: reason ?? undefined };
                    })
                  : curReflTask !== undefined
                    ? Promise.resolve().then(() => {
                        frame.secondaryTransport?.resolveDomainGpuQualification(
                          command,
                          "reflection",
                          false,
                          {
                            reason: "reflection GPU actual work and completion counters unavailable"
                          }
                        );
                        return false;
                      })
                    : pending
                      ? qualifyCounterZero(command, pending.buffer, pending.byteOffset)
                      : Promise.resolve(false);
              receipt.qualifyGpu(
                "reflection",
                command,
                qualified,
                "actual reflection source/visibility/medium support pending"
              );
            }
            if (frame.worldQuery) receipt.consume("world", "reflection", command, [frame.worldQuery], valid && optical.opticalWorldRoute !== "screen");
          }
        }
      )
    );
    for (const id of [
      deferredGbufToken!,
      result.frame.depth,
      result.frame.visibilityKey,
      builtHzb!,
      seed,
      identity,
      previousIdentity!,
      seedView,
      instanceRevs,
      instances,
      gpuPreviousExposure,
      gpuPriorExposure
    ]) {
      reflectionPass.read(id);
    }
    for (const optical of [
      physicalEnvironmentSun,
      atmosphereEnvironment,
      ensureOpticalAerial(),
      fogParamsResource,
      fogIntegratedResource,fogRgbIntegrated,fogRgbExtinction,fogDirectionalIncident
    ]) {
      if (optical !== undefined) {
        reflectionPass.read(optical);
      }
    }
    for (const giRes of [giField, giVisibility, giMeta, giOctFiltered, giProbeGeom]) {
      if (giRes !== undefined) {
        reflectionPass.read(giRes);
      }
    }
    if(visibleIncidentToken!==undefined)reflectionPass.read(visibleIncidentToken);
    reflectionPass.read(reflectionState);
    reflectionState = reflectionPass.write(reflectionState);
    const reflRate = screenSpaceReflectionRate(request.reflectionResolution ?? "low-rate");
    const reflWorkW = Math.ceil(request.internalWidth / reflRate);
    const reflWorkH = Math.ceil(request.internalHeight / reflRate);
    if (sssrDiagnosticMode(request.debugView) !== undefined) {
      reflectionDiagnostic = reflectionPass.create("SSSR/selected diagnostic", {
        kind: "transient_buffer",
        size: reflWorkW * reflWorkH * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
    }
    if (sssrSignalCaptureMode(request.debugView) !== undefined) {
      reflectionCapture = reflectionPass.create("SSSR/selected signal capture", {
        kind: "transient_texture",
        width: reflWorkW,
        height: reflWorkH,
        format: "r32uint",
        domain: "internal-half",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
      });
    }
  }

  if (usesDeferred) {
    const resolveNode = graph.withStage("surface", "NativeSurface", () =>
      graph.add("NativeSurface/DeferredResolve", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const texture = (id: ResourceId): GPUTexture => {
          const resource = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return resource.gpu_texture ?? resource;
        };
        const command = context.encoder as GPUCommandContext;
        const receipt = frame.startupOpticalReceipt;
        const fadeWord = receipt?.wants("gi") ? owners.surface.preparedGiFadeWord : 0;
        const reflectionResolved = reflectionsActive ? frame.reflections!.frame.resolved : undefined;
        const optical = owners.surface.encodeDeferredResolve(command.gpu_encoder,deferredResolveInput(frame,resources,command,reflectionResolved,!separateSceneDirect));
        if (receipt) {
          if (giField !== undefined && giVisibility !== undefined && giMeta !== undefined && giOctFiltered !== undefined && giProbeGeom !== undefined && giEnvDiffuse !== undefined && giEnvVisibility !== undefined) {
            const giEncodedAtFullFade = optical?.opticalGi === true && fadeWord === 65535;
            const giExactMode =
              giEncodedAtFullFade &&
              optical?.opticalGiReceiverCurrent === true &&
              optical?.opticalGiSingleDiff === true;
            const giConsumeQual = !giEncodedAtFullFade
              ? "pending"
              : giExactMode
                ? "exact-complete"
                : "provisional-approx";
            const giConsumeReason = !giEncodedAtFullFade
              ? "GI resolve not encoded at full uploaded fade"
              : !optical?.opticalGiReceiverCurrent
                ? "GI current-only receiver evaluation inactive"
                : !optical?.opticalGiSingleDiff
                  ? "GI far-fade IBL fallback mix active"
                  : null;
            receipt.consume(
              "gi",
              "surface",
              command,
              [texture(giField), texture(giVisibility), texture(giMeta), texture(giOctFiltered), resources.get(giProbeGeom) as GPUBuffer, texture(giEnvDiffuse), texture(giEnvVisibility)],
              giExactMode,
              giConsumeReason ?? "GI resolve not encoded at full uploaded fade",
              giConsumeQual
            );
            if (giExactMode && receipt.wants("gi") && optical?.opticalGiGapStatsBuffer) {
              const provisionalFillAllowed = !captureAmortizationOff("transport.disable-provisional-gi-gap");
              const gapQualified = readQualifiedCounterSlices(
                command,
                "Startup GI sub-probe gap qualification",
                [{ source: optical.opticalGiGapStatsBuffer, offset: 0, wordCount: 2 }]
              ).then((words) => {
                if (!words || words.length < 2) {
                  return false;
                }
                const unresolvedGapPixels = words[0]!;
                const provisionalFillPixels = words[1]!;
                if (owners.surface.deferredLighting) {
                  owners.surface.deferredLighting.lastGiGapStats = Object.freeze({
                    commandId: command.id,
                    unresolvedGapPixels,
                    provisionalFillPixels,
                    provisionalFillAllowed
                  });
                }
                if (unresolvedGapPixels === 0) {
                  return true;
                }
                const usedProvisional = provisionalFillAllowed && provisionalFillPixels > 0;
                return {
                  ok: false,
                  failureQualification: usedProvisional
                    ? ("provisional-approx" as const)
                    : ("pending" as const),
                  reason: usedProvisional
                    ? "GI sub-probe pixels used provisional gap fill"
                    : "GI sub-probe pixels remain unresolved without screen-probe support"
                };
              });
              receipt.qualifyGpu(
                "gi",
                command,
                gapQualified,
                provisionalFillAllowed
                  ? "GI sub-probe pixels used provisional gap fill"
                  : "GI sub-probe pixels remain unresolved without screen-probe support",
                provisionalFillAllowed ? "provisional-approx" : "pending"
              );
            }
          }
          if (reflectionResolved) receipt.consume("reflection", "surface", command, [reflectionResolved.radiance, reflectionResolved.virtualMotion, reflectionResolved.statistics, reflectionResolved.secondaryBase, reflectionResolved.frameTag ?? 0], optical?.opticalReflection === true);
          if (sunShadowMask !== undefined) receipt.consume("sunShadow", "surface", command, [texture(sunShadowMask)], optical?.opticalSun === true);
          if (optical?.opticalLocal) {
            receipt.produce("localLights", command, [optical.opticalLocal], true);
            if(receipt.wants("localLights"))receipt.qualifyGpu("localLights",command,qualifyLocalDirect(command,optical.opticalLocal),"actual local visibility remains unresolved");
            receipt.consume("localLights", "surface", command, [optical.opticalLocal], true);
          }
          if (frame.worldQuery) receipt.consume("world", "local", command, [frame.worldQuery], optical?.opticalLocalWorld === true);
        }
        if (
          frameTemporalPolicy(request) === "bypass" &&
          !(request.hasGroundCover && owners.groundCover !== undefined) &&
          !(request.hasImpostors && owners.impostors !== undefined)
        ) {
          frame.temporalSeed.acceptSurfaceWrite(command, {
            seed: texture(seed),
            response: texture(reactive),
            identity: texture(identity)
          });
        }
      })
    );
    declareDeferredLightingReads(resolveNode,!separateSceneDirect);
    if(visibleIncidentToken!==undefined)resolveNode.read(visibleIncidentToken);
    if (reflectionState >= 0) {
      resolveNode.read(reflectionState);
    }
    resolveNode.read(nativeHdr);
    resolveNode.read(reactive);
    if (frameTemporalPolicy(request) === "bypass") {
      resolveNode.read(seed);
    }
    nativeHdr = resolveNode.write(nativeHdr);
    reactive = resolveNode.write(reactive);
  } else {
    const native = graph.withStage("surface", "NativeSurface", () =>
      graph.add("NativeSurface/native opaque", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const texture = (id: ResourceId): GPUTexture => {
          const resource = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return resource.gpu_texture ?? resource;
        };
        prepareNative(data, resources, true);
        const command = context.encoder as GPUCommandContext;
        owners.surface.encode(command.gpu_encoder);
        if (
          frameTemporalPolicy(request) === "bypass" &&
          !(request.hasGroundCover && owners.groundCover !== undefined) &&
          !(request.hasImpostors && owners.impostors !== undefined)
        ) {
          frame.temporalSeed.acceptSurfaceWrite(command, {
            seed: texture(seed),
            response: texture(reactive),
            identity: texture(identity)
          });
        }
      })
    );
    for (const resource of vtResources) {
      native.read(resource);
    }
    if (vtFeedback !== undefined) {
      vtFeedback = native.write(vtFeedback);
    }
    for (const id of [
      cameraBuffer,
      result.frame.visibilityKey,
      result.frame.depth,
      builtHzb,
      result.frame.meshletWork.records,
      frameInstancesAfterShadow,
      result.frame.frameGeometry,
      vertexPayload,
      gpuPreviousExposure,
      lightRecords,
      clusters?.parameters,
      clusters?.lookup,
      clusters?.data,
      surfaceEnvironment?.diffuse,
      surfaceEnvironment?.specular,
      surfaceEnvironment?.dfg,
      sunShadowMask,
      vsmSamplingConstants,
      vsmAtlasDepth,
      vsmContentVersion,
      clusters?.lookup,
      finalLighting,
      lightingRanges,
      giField,
      giVisibility,
      giMeta,
      physicalEnvironmentSun,
      atmosphereEnvironment,
      windField,
      surfaceWeatherUniform,
      precipitationOcclusionPacked,
      virtualMetadata,
      ...(virtualBanks ?? [])
    ]) {
      if (id !== undefined && id !== null) {
        native.read(id);
      }
    }
    nativeHdr = native.create("NativeSurface/HDR", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "rgba16float",
      domain: "internal-full",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST
    });
    native.read(executionTilesReady);
    native.read(reactive);
    if (frameTemporalPolicy(request) === "bypass") {
      native.read(seed);
      native.read(identity);
    }
    reactive = native.write(reactive);
  }
  let sceneDepth = result.frame.depth;
  if (
    request.hasGroundCover &&
    owners.groundCover !== undefined &&
    groundCoverVis !== undefined &&
    groundCoverDepth !== undefined
  ) {
    const gcOwner = owners.groundCover;
    const gcVisId = groundCoverVis;
    const gcDepthId = groundCoverDepth;
    const gcSunShadowId = sunShadowMask;
    const gcShadeNode = graph.withStage("surface", "GroundCoverShade", () =>
      graph.add("Foliage/ground cover deferred shade", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const command = context.encoder as GPUCommandContext;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const lightingEntries = request.hasLit
          ? nativeLightingEntries(frame, resources, { includeAo: false })
          : [...owners.surface.absentEnvironmentEntries];
        const hasSurfaceWeather = surfaceWeatherUniform !== undefined;
        if (surfaceWeatherUniform !== undefined) {
          lightingEntries.push({
            binding: 23,
            resource: { buffer: resources.get(surfaceWeatherUniform) as GPUBuffer }
          });
        }
        const physicalSun = frame.environment !== null;
        const vsmFilter =
          physicalSun && vsmSamplingConstants !== null && vsmAtlasDepth !== null ? "point" : null;
        gcOwner.encodeShade(command.gpu_encoder, {
          width: request.internalWidth,
          height: request.internalHeight,
          visibilityTarget: texture(gcVisId),
          depthTarget: texture(gcDepthId),
          colorTarget: texture(nativeHdr),
          lightingEntries,
          hasLights: request.hasLit,
          physicalSun,
          vsmFilter,
          surfaceWeather: hasSurfaceWeather,
          wind: frame.view.globalWind.bindings,
          sunShadowMaskTexture: gcSunShadowId !== undefined ? texture(gcSunShadowId) : undefined,
          temporal: {
            seedTarget: texture(seed),
            responseTarget: texture(reactive),
            identityTarget: texture(identity)
          }
        });
        if (
          frameTemporalPolicy(request) === "bypass" &&
          !(request.hasImpostors && owners.impostors !== undefined)
        ) {
          frame.temporalSeed.acceptSurfaceWrite(command, {
            seed: texture(seed),
            response: texture(reactive),
            identity: texture(identity)
          });
        }
      })
    );
    for (const id of [
      nativeHdr,
      seed,
      reactive,
      identity,
      gcVisId,
      gcDepthId,
      gcSunShadowId,
      windField,
      gpuPreviousExposure,
      lightRecords,
      clusters?.parameters,
      clusters?.lookup,
      clusters?.data,
      finalLighting,
      surfaceEnvironment?.diffuse,
      surfaceEnvironment?.specular,
      surfaceEnvironment?.dfg,
      vsmSamplingConstants,
      vsmAtlasDepth,
      vsmContentVersion,
      lightingRanges,
      physicalEnvironmentSun,
      atmosphereEnvironment,
      surfaceWeatherUniform
    ]) {
      if (id !== undefined && id !== null) {
        gcShadeNode.read(id);
      }
    }
    nativeHdr = gcShadeNode.write(nativeHdr);
    seed = gcShadeNode.write(seed);
    reactive = gcShadeNode.write(reactive);
    identity = gcShadeNode.write(identity);
    sceneDepth = gcDepthId;
  }
  if (request.hasImpostors && owners.impostors !== undefined) {
    const impostorPassOwner = owners.impostors;
    let impostorVis = -1;
    const impostorRender = graph.withStage("surface", "OctahedralImpostors", () =>
      graph.add("Foliage/octahedral impostors", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const command = context.encoder as GPUCommandContext;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const impBindings = frame.job.prepared.execution.impostorBindings;
        const atlasBindings = frame.view.impostorAtlas.bindings;
        if (impBindings && atlasBindings) {
          const gpuCam = frame.view.camera;
          const camWorld = frame.camera.worldMatrix;
          const prevCam = frame.temporalSeed.previousCamera;
          const lightingEntries = request.hasLit
            ? nativeLightingEntries(frame, resources, { includeAo: false })
            : [...owners.surface.absentEnvironmentEntries];
          const hasSurfaceWeather = surfaceWeatherUniform !== undefined;
          if (surfaceWeatherUniform !== undefined) {
            lightingEntries.push({
              binding: 23,
              resource: { buffer: resources.get(surfaceWeatherUniform) as GPUBuffer }
            });
          }
          const physicalSun = frame.environment !== null;
          const vsmFilter =
            physicalSun && vsmSamplingConstants !== null && vsmAtlasDepth !== null ? "stable-pcf" : null;
          impostorPassOwner.encodeRender(command.gpu_encoder, {
            width: request.internalWidth,
            height: request.internalHeight,
            viewMatrix: frame.camera.viewMatrix,
            projectionMatrix: gpuCam.projectionMatrix,
            viewProjection: gpuCam.viewProjectionMatrix,
            inverseViewProjection: gpuCam.view_projection_matrix_inverse,
            previousView: prevCam.view,
            previousProjection: prevCam.projection,
            cameraPosition: [camWorld[12]!, camWorld[13]!, camWorld[14]!],
            hasPreviousCamera: frame.temporalSeed.frame.previousValid,
            debugOverlay: frame.view.environment.scene.impostorDebugOverlay,
            frameIndex: frame.frameIndex,
            worldToUnit: frame.view.environment.scene.physical_environment.worldToUnit,
            mipBias: resolveTsrMipBias(frame),
            preExposure: resources.get(gpuPreviousExposure) as GPUBuffer,
            sourceInstances: impBindings.sourceInstances,
            visibleImpostors: impBindings.visibleSlots,
            indirectArgs: impBindings.drawArgs,
            atlas: atlasBindings,
            lightingEntries,
            hasLights: request.hasLit,
            physicalSun,
            vsmFilter,
            surfaceWeather: hasSurfaceWeather,
            visibilityTarget: texture(impostorVis),
            depthTarget: texture(sceneDepth),
            colorTarget: texture(nativeHdr),
            temporal: {
              seedTarget: texture(seed),
              responseTarget: texture(reactive),
              identityTarget: texture(identity)
            }
          });
        }
        if (frameTemporalPolicy(request) === "bypass") {
          frame.temporalSeed.acceptSurfaceWrite(command, {
            seed: texture(seed),
            response: texture(reactive),
            identity: texture(identity)
          });
        }
      })
    );
    for (const id of [
      nativeHdr,
      sceneDepth,
      seed,
      reactive,
      identity,
      frameInstancesAfterShadow,
      gpuPreviousExposure,
      lightRecords,
      clusters?.parameters,
      clusters?.lookup,
      clusters?.data,
      surfaceEnvironment?.diffuse,
      surfaceEnvironment?.specular,
      surfaceEnvironment?.dfg,
      vsmSamplingConstants,
      vsmAtlasDepth,
      vsmContentVersion,
      lightingRanges,
      physicalEnvironmentSun,
      atmosphereEnvironment,
      surfaceWeatherUniform
    ]) {
      if (id !== undefined && id !== null) {
        impostorRender.read(id);
      }
    }
    impostorVis = impostorRender.create("Foliage/impostor visibility", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "r32uint",
      domain: "internal-full",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    nativeHdr = impostorRender.write(nativeHdr);
    sceneDepth = impostorRender.write(sceneDepth);
    seed = impostorRender.write(seed);
    reactive = impostorRender.write(reactive);
    identity = impostorRender.write(identity);
  }
  const temporalMask =
    (temporalPolicy !== "bypass" && !inlineTemporalClassify) || temporalDebug
      ? graph.withStage("temporal-classification", "temporalSeed", () =>
          owners.temporalSeed.addClassification(
            graph,
            {
              seed,
              response: reactive,
              identity,
              previousIdentity,
              depth: sceneDepth,
              viewBuffer: seedView,
              instanceRevs,
              sourceInstances: instances
            },
            bindSeed,
            temporalPolicy === "bypass"
          )
        )
      : null;
  if ((request.globalIllumination !== undefined || reflectionsActive) && !request.bootstrapShading) {
    const hdrOverwrittenByDebug = nativeSurfaceDebugMode(request.debugView) !== 0;
    const captureLighting = !hdrOverwrittenByDebug;
    const prevLitStage = request.globalIllumination !== undefined ? "global-illumination" : "sssr";
    const prevLitLabel =
      request.globalIllumination !== undefined
        ? "GI/capture previous lit color"
        : "SSSR/capture previous lit color";
    const prevLitScopeName =
      request.globalIllumination !== undefined ? "GI/captureLit" : "SSSR/captureLit";
    const giCap = graph.withStage(prevLitStage, prevLitScopeName, () =>
      graph.add(prevLitLabel, nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        // A lighting diagnostic (diffuse-only, direct-only, ...) replaces the lit HDR with one term. Feeding that
        // back as the previous lit colour would make SSSR and GI screen hits reflect / bounce the isolated term,
        // so a term would no longer be what it contributes to the full frame (2026-12-10 component ledger:
        // SSSR -20..-40 % in diagnostic modes). Hold the last full-lighting capture instead.
        const lightingDiagnostic =
          (frame.view.environment.scene.physical_environment.lightingDiagnostic ?? "all") !== "all";
        const source = captureLighting && !lightingDiagnostic
          ? {
              litColor: texture(nativeHdr),
              depth: texture(sceneDepth),
              instanceId: texture(identity),
              preExposure: resources.get(gpuPreviousExposure) as GPUBuffer
            }
          : null;
        frame.prevLit?.encodeCapture(context.encoder as GPUCommandContext, {
          viewFrameIndex: frame.frameIndex,
          viewProjection: frame.view.camera.viewProjectionMatrix,
          source,
          hold: hdrOverwrittenByDebug || lightingDiagnostic
        });
      })
    );
    giCap.read(nativeHdr);
    if (captureLighting) {
      giCap.read(sceneDepth);
      giCap.read(identity);
      giCap.read(gpuPreviousExposure);
    }
    giCap.make_side_effect();
  }
  const hasOit = frameHasOit(request);
  const hasSeparateTranslucency = frameHasSeparateTranslucency(request);
  const hasRefractiveTransmission = frameHasRefractiveTransmission(request);
  const aoTemporalPreview = request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal;
  let reflectedHdr = nativeHdr;
  if (
    hasRefractiveCaustics &&
    usesDeferred &&
    (request.physicalEnvironment || request.hasLit) &&
    !aoTemporalPreview
  ) {
    const causticsInputHdr = reflectedHdr;
    let causticsOutputHdr = -1;
    const causticsNode = graph.withStage("surface", "RefractiveCaustics", () =>
      graph.add("Caustics/RefractivePhotonSplat+Resolve", nativeFrame, (data, resources, context) => {
        const f = data.bindings;
        const command = context.encoder as GPUCommandContext;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const hdrIn = texture(causticsInputHdr);
        const hdrOut = texture(causticsOutputHdr);
        const causticsOwner = f.refractiveCausticsOwner;
        const bounds = f.refractiveCasterBounds;
        const casters = f.refractiveCasters;
        const punctualLights = f.refractivePunctualLights ?? [];
        const rectLights=f.refractiveRectLights??[];
        const rt0 = owners.surface.lastProducts?.deferredGbuf?.rt0 ?? null;
        const rt2 = owners.surface.lastProducts?.deferredGbuf?.rt2 ?? null;
        const rt1=owners.surface.lastProducts?.deferredGbuf?.rt1??null;
        const closurePool=owners.surface.lastProducts?.deferredGbuf?.closurePool??null;
        const shadowQuery = resolveInlineQuery(f);
        const pe = f.view.environment.scene.physical_environment;
        const disableCausticDemandCulling = !captureAmortizationOff("revert.transport-caustic-demand-truncate") || captureAmortizationOff("transport.disable-caustic-demand-culling");
        const sunPeakRaw = pe.solarEnabled
          ? Math.max(pe.sunIrradiance[0]!, pe.sunIrradiance[1]!, pe.sunIrradiance[2]!)
          : 0;
        const sunPhysicallyPositive =
          Boolean(request.physicalEnvironment) &&
          pe.solarEnabled &&
          sunPeakRaw > 0 &&
          pe.sunDirectionWorld[1]! > 0;
        const sunActive =
          Boolean(request.physicalEnvironment) &&
          pe.solarEnabled &&
          (disableCausticDemandCulling ? pe.sunDirectionWorld[1]! > 0 : pe.sunDirectionWorld[1]! > 0.01);
        const grazingSunCulled = sunPhysicallyPositive && !sunActive;
        const preCulledCasters = f.preCulledCausticCasterCount ?? 0;
        const preCulledEmitters =
          (f.preCulledCausticEmitterCount ?? 0) +
          (grazingSunCulled ? Math.max(1, casters?.length ?? 1) : 0);
        let encoded = false;
        let causticsQualification:
          | "exact-complete"
          | "no-demand"
          | "known-zero"
          | "provisional-approx"
          | "pending"
          | "unsupported" = "pending";
        let causticsValid = false;
        let causticsReason: string | null = null;
        if (
          causticsOwner &&
          (bounds || (casters && casters.length > 0) || preCulledCasters > 0) &&
          rt0 &&
          shadowQuery &&
          (sunActive || punctualLights.length > 0 || rectLights.length>0 || preCulledEmitters > 0 || preCulledCasters > 0)
        ) {
          const sunDir: readonly [number, number, number] = [
            pe.sunDirectionWorld[0]!,
            pe.sunDirectionWorld[1]!,
            pe.sunDirectionWorld[2]!
          ];
          const sunIrr = sunActive
            ? pe.source === "physical"
              ? physicalGroundSunIrradiance(pe.sunIrradiance, sunDir[1])
              : ([pe.sunIrradiance[0]!, pe.sunIrradiance[1]!, pe.sunIrradiance[2]!] as const)
            : ([0, 0, 0] as const);
          const coverageMaterials = resolveCoverageMaterials(f);
          const hasMaskedMaterials = f.runtime.nativeMaterials?.hasMask === true;
          const causticResult=captureSceneFieldCandidate()?
            causticsOwner.resolveCurrentPhotonProducts(command,{width:request.internalWidth,height:request.internalHeight,
              deferredRt0:rt0,deferredRt2:rt2,sceneDepth:texture(sceneDepth),hdrIn,hdrOut,
              receiver:rt1&&f.worldQuery?.query&&f.worldQuery.epochsConsistent&&f.worldQuery.command===command?
                {rt1,winner:texture(result.frame.visibilityKey),instances:resources.get(instances) as GPUBuffer,ordinals:f.worldQuery.query.physicalOrdinalBuffer,closurePool}:undefined}):
            causticsOwner.encodeDetailed({
            command,
            width: request.internalWidth,
            height: request.internalHeight,
            viewProjection: f.view.gpu_camera_state.viewProjectionMatrix,
            inverseViewProjection: f.view.gpu_camera_state.view_projection_matrix_inverse,
            cameraPosition: [
              f.camera.worldMatrix[12]!,
              f.camera.worldMatrix[13]!,
              f.camera.worldMatrix[14]!
            ],
            sunDirectionToLight: sunDir,
            sunIrradiance: sunIrr,
            sunActive,
            punctualLights,rectLights,
            preExposure: f.preExposure.multiplier,
            casterBounds: bounds,
            casters,
            deferredRt0: rt0,
            deferredRt2: rt2,
            sceneDepth: texture(sceneDepth),
            hdrIn,
            hdrOut,
            shadowQuery,
            coverageMaterials,
            hasMaskedMaterials,
            revertSingleUnionGrid: captureAmortizationOff("revert.m5-caustics"),
            disableDemandCulling: disableCausticDemandCulling,
            preCulledCasterCount: preCulledCasters,
            preCulledEmitterCount: preCulledEmitters
          });
          encoded=causticResult?.encoded===true;
          if(causticResult===null){causticsQualification="pending";causticsReason="current photon source not published";}
          else{
          const prospectiveExact =
            !captureSceneFieldCandidate() && causticResult.encoded &&
            causticResult.outcome === "encoded" &&
            Boolean(f.startupOpticalReceipt?.wants("caustics"));
          causticsQualification = prospectiveExact ? "exact-complete" : causticResult.qualification;
          causticsValid =
            causticsQualification === "exact-complete" ||
            causticsQualification === "no-demand" ||
            causticsQualification === "known-zero";
          causticsReason = prospectiveExact ? null : causticResult.reason;
          }
        } else if (!bounds && !(casters && casters.length > 0) && preCulledCasters === 0) {
          causticsQualification = "no-demand";
          causticsValid = true;
          causticsReason = "no active refractive caustic casters";
        } else if (!sunActive && punctualLights.length === 0 && rectLights.length===0 && preCulledEmitters === 0) {
          causticsQualification = "known-zero";
          causticsValid = true;
          causticsReason = "no active solar or punctual caustic illumination";
        } else if (!sunActive && punctualLights.length === 0 && rectLights.length===0 && preCulledEmitters > 0) {
          causticsQualification = "provisional-approx";
          causticsValid = false;
          causticsReason = "positive-support solar or punctual caustic emitters culled by demand heuristic";
        } else {
          causticsQualification = "pending";
          causticsValid = false;
          causticsReason = "caustics query or G-Buffer dependency unavailable";
        }
        if (f.startupOpticalReceipt) {
          f.startupOpticalReceipt.produce(
            "caustics",
            command,
            [hdrOut],
            causticsValid,
            causticsReason,
            causticsQualification
          );
          f.startupOpticalReceipt.consume(
            "caustics",
            "resolve",
            command,
            [hdrOut],
            causticsValid,
            causticsReason,
            causticsQualification
          );
          if (encoded && causticsOwner && f.startupOpticalReceipt.wants("caustics")) {
            const pendingBuf = causticsOwner.lastOpticalPendingBuffer;
            const causticsQualified =
              pendingBuf &&
              pendingBuf.commandId === command.id &&
              pendingBuf.byteOffset + 4 <= pendingBuf.buffer.size
                ? Promise.all([
                    readQualifiedCounterSlices(command, "Startup caustics GPU qualification", [
                      { source: pendingBuf.buffer, offset: pendingBuf.byteOffset, wordCount: 1 }
                    ]),
                    shadowQuery
                      ? shadowQuery.missingGeometryQualification(command)
                      : Promise.resolve(true)
                  ]).then(([words, geomOk]) => {
                    const gpuPending = words && words.length >= 1 ? words[0]! : null;
                    const geomReason = !geomOk
                      ? "refractive caustics intersected missing source geometry"
                      : null;
                    const updated = causticsOwner.resolveGpuQualification(
                      command.id,
                      gpuPending,
                      geomReason
                    );
                    if (gpuPending === 0 && geomOk) {
                      return true;
                    }
                    return {
                      ok: false,
                      failureQualification: "pending" as const,
                      reason:
                        updated?.reason ??
                        "refractive caustics GPU trace left unresolved geometry, coverage, or continuation overflow"
                    };
                  })
                : Promise.resolve().then(() => {
                    const updated = causticsOwner.resolveGpuQualification(
                      command.id,
                      null,
                      "caustics GPU pending counter readback unavailable"
                    );
                    return {
                      ok: false,
                      failureQualification: "pending" as const,
                      reason: updated?.reason ?? "caustics GPU pending counter readback unavailable"
                    };
                  });
            f.startupOpticalReceipt.qualifyGpu(
              "caustics",
              command,
              causticsQualified,
              "refractive caustics GPU trace left unresolved geometry, coverage, or continuation overflow",
              "pending"
            );
          }
        }
        if (!encoded) {
          command.gpu_encoder.copyTextureToTexture(
            { texture: hdrIn },
            { texture: hdrOut },
            [request.internalWidth, request.internalHeight, 1]
          );
        }
      })
    );
    causticsNode.read(causticsInputHdr);
    if(causticWorldReady!==undefined)causticsNode.read(causticWorldReady);
    causticsNode.read(sceneDepth);causticsNode.read(result.frame.visibilityKey);causticsNode.read(instances);
    if (deferredGbufToken !== undefined) {
      causticsNode.read(deferredGbufToken);
    }
    causticsNode.read(cameraBuffer);
    causticsNode.read(gpuPreviousExposure);
    if (physicalEnvironmentSun !== undefined) {
      causticsNode.read(physicalEnvironmentSun);
    }
    if (vtFeedback !== undefined) {
      vtFeedback = causticsNode.write(vtFeedback);
    }
    causticsOutputHdr = causticsNode.create("Caustics/resolved HDR", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "rgba16float",
      domain: "internal-full",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST
    });
    reflectedHdr = causticsOutputHdr;
  }
  let oit:
    | {
        accumulation: ResourceId;
        reveal: ResourceId;
        nearColor: ResourceId;
        layers: ResourceId;
        receiver?: ResourceId;
        receiverDepth?: ResourceId;
      }
    | undefined;
  const buildTransparencyLightingEntries = (
    frame: SceneFrameBindings,
    resources: { get(id: ResourceId): unknown }
  ): GPUBindGroupEntry[] => {
    const entries = nativeLightingEntries(frame, resources, { includeAo: false }).filter(
      (entry) => ![11, 14, 20, 29, 30].includes(entry.binding)
    );
    if (request.hasLit) {
      entries.push(...owners.surface.ltcGgxLutHardwareEntries);
    }
    if (frame.ambientFillUniform !== undefined) {
      entries.push({
        binding: NATIVE_AMBIENT_FILL_BINDING,
        resource: { buffer: frame.ambientFillUniform }
      });
    }
    // Forward receiver bindings are published by the actual NativeTransparency
    // owner after its same-command raster/query; never borrow opaque probe depth.
    if (frame.environment) {
      const sampler = owners.transparency.airSampler;
      entries.push(
        { binding: 14, resource: frame.environment.luts.views.transmittance },
        { binding: 19, resource: frame.environment.atmosphereView!.aerialPerspective },
        { binding: 20, resource: sampler }
      );
      if (!request.hasLit) {
        entries.push({ binding: 12, resource: { buffer: frame.environment.parameters } });
      }
      if (frame.fogOwner !== undefined) {
        entries.push(
          { binding: 23, resource: { buffer: frame.fog?.parametersBuffer ?? frame.fogOwner.parameters } },
          { binding: 24, resource: frame.fog?.integratedView ?? frame.fogOwner.integratedView },
          { binding: 25, resource: frame.environment.luts.views.irradiance },
          ...(request.fogRgbExtinction&&fogRgbIntegrated!==undefined?[{binding:26,resource:resolveTextureView(resources.get(fogRgbIntegrated))}]:[])
        );
      }
      const shvView = frame.sharedShadowVolumeOwner?.currentView ?? null;
      const shvParams = frame.sharedShadowVolumeOwner?.paramsBuffer ?? null;
      if (shvView !== null && shvParams !== null) {
        entries.push(
          { binding: NATIVE_SHARED_SHADOW_VOLUME_BINDING, resource: shvView },
          { binding: NATIVE_SHARED_SHADOW_PARAMS_BINDING, resource: { buffer: shvParams } }
        );
      }
    }
    return entries;
  };
  if (hasOit) {
    const transparent = graph.withStage("transparency", "NativeTransparency", () =>
      graph.add("Transparency/native layered OIT", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const entries = buildTransparencyLightingEntries(frame, resources);
        owners.transparency.encode(context.encoder as GPUCommandContext, {
          geometry: nativeWinnerGeometry(
            frame.job.prepared.execution.transparent ?? frame.job.prepared.execution,
            frame.runtime
          ),
          capacity: frame.job.prepared.execution.transparent!.capacity.refs,
          execution: frame.job.prepared.execution.transparent!,
          publication: frame.runtime.nativeMaterials!.publication,
          camera: resources.get(cameraBuffer) as GPUBuffer,
          preExposure: resources.get(gpuPreviousExposure) as GPUBuffer,
          frameIndex: frame.frameIndex,
          lightingDiagnostic:
            PHYSICAL_LIGHTING_DIAGNOSTICS[
              frame.view.environment.scene.physical_environment.lightingDiagnostic
            ],
          worldToUnit: frame.view.environment.scene.physical_environment.worldToUnit,
          depth: texture(sceneDepth),
          accumulation: texture(oit!.accumulation),
          reveal: texture(oit!.reveal),
          nearColor: texture(oit!.nearColor),
          layers: resources.get(oit!.layers) as GPUBuffer,
          temporal:
            temporalPolicy === "bypass"
              ? undefined
              : {
                  receiver: texture(oit!.receiver!),
                  depth: texture(oit!.receiverDepth!),
                  viewBuffer: resources.get(seedView) as GPUBuffer
                },
          forwardIncident:{
            enabled:request.globalIllumination!==undefined||frame.forwardShadowDemand===true,
            indirectEnabled:request.globalIllumination!==undefined,
            visibilityEnabled:frame.forwardVisibilityEnabled!==false,
            directQualified:frame.forwardShadowDemand===true||frame.forwardVisibilityEnabled===false||!frame.view.environment.lights.hasShadowedLocalSources,
            worldQuery:frame.worldQuery??null,gi:frame.gi??null,
            lights:frame.view.environment.lights,
            mediumBounds:frame.secondaryMediumBounds,fog:frame.fog??null,mediumEnabled:frame.fog?.enabled===true,sourceEnvironment:secondaryEnvironmentFor(frame,request.environmentSource),
            referenceCamera:[frame.camera.worldMatrix[12]!,frame.camera.worldMatrix[13]!,frame.camera.worldMatrix[14]!],
            qualification:frame.startupOpticalReceipt?.wants("transparency") ? result=>{
              const receipt=frame.startupOpticalReceipt!,cmd=context.encoder as GPUCommandContext;
              receipt.qualifyGpu("transparency",cmd,result,"actual transparent receiver incident support pending");
              if((request.globalIllumination!==undefined||frame.forwardShadowDemand===true)&&frame.worldQuery){
                receipt.consume("world","forwardOit",cmd,[frame.worldQuery],frame.worldQuery.ready&&frame.worldQuery.epochsConsistent);
                receipt.qualifyGpu("world",cmd,result,"actual transparent world receiver unresolved");
              }
            } : undefined
          },
          lightingEntries: entries,
          virtualFeedback: frame.virtualTextures?.frameFeedback
        });
        const optical=frame.startupOpticalReceipt;
        if(optical?.wants("transparency")){
          const command=context.encoder as GPUCommandContext;
          const layers=resources.get(oit!.layers) as GPUBuffer;
          const fwdTask = frame.secondaryTransport?.lastDomainReceipts.get("forward-incident");
          const curFwd = fwdTask?.commandId === command.id ? fwdTask : undefined;
          const fwdUnsupported = curFwd?.taskState === "unsupported-capability";
          const fwdInvalid = curFwd?.taskState === "invalid-input";
          const transQual = fwdInvalid
            ? "invalid"
            : fwdUnsupported
              ? "unsupported"
              : "exact-complete";
          optical.produce(
            "transparency",
            command,
            [layers],
            !fwdUnsupported && !fwdInvalid,
            curFwd?.reason ?? null,
            transQual
          );
          if (!fwdUnsupported && !fwdInvalid) {
            optical.qualifyGpu(
              "transparency",
              command,
              qualifyNativeOit(command, layers, request.internalWidth * request.internalHeight),
              "actual transparent fragments exceed or invalidate exact record support"
            );
          }
        }
        frame.job.prepared.execution.transparent?.publishDemandFeedback(
          context.encoder as GPUCommandContext,
          frame.job.streamingRuntime,
          frame.job.demandFrameIndex,
          transparentDemandContext(frame.job.demandContext),
          frame.job.runtime.scene
        );
      })
    );
    const target = (name: string, format: GPUTextureFormat): ResourceId =>
      transparent.create(name, {
        kind: "transient_texture",
        width: request.internalWidth,
        height: request.internalHeight,
        format,
        domain: "internal-full",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
    oit = {
      accumulation: target("Transparency/FP32 Accum", "rgba32float"),
      reveal: target("Transparency/FP32 Reveal", "r32float"),
      nearColor: target("Transparency/near radiance", "rgba16float"),
      layers: transparent.create("Transparency/true fragment arena", {
        kind: "transient_buffer",
        size: request.oitArenaBytes??owners.transparency.oitLayerBytes(request.internalWidth,request.internalHeight),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      })
    };
    if (temporalPolicy !== "bypass") {
      oit.receiver = target("Transparency/temporal receiver", "rgba32float");
      oit.receiverDepth = transparent.create("Transparency/temporal receiver depth", {
        kind: "transient_texture",
        width: request.internalWidth,
        height: request.internalHeight,
        format: "depth32float",
        domain: "internal-full",
        usage: GPUTextureUsage.RENDER_ATTACHMENT
      });
    }
    for (const id of [
      ...(temporalPolicy === "bypass" ? [] : [seedView]),
      cameraBuffer,
      sceneDepth,
      giField,
      giVisibility,
      giMeta,
      result.frame.meshletWork.records,
      frameInstancesAfterShadow,
      result.frame.frameGeometry,
      vertexPayload,
      gpuPreviousExposure,
      lightRecords,
      clusters?.parameters,
      clusters?.lookup,
      clusters?.data,
      lightingRanges,
      surfaceEnvironment?.diffuse,
      surfaceEnvironment?.specular,
      surfaceEnvironment?.dfg,
      vsmSamplingConstants,
      vsmAtlasDepth,
      vsmContentVersion,
      physicalEnvironmentSun,
      atmosphereEnvironment,
      ensureOpticalAerial(),
      opticalSkyIrradiance,
      virtualMetadata,
      ...(virtualBanks ?? []),
      ...vtResources,
      ...transparentGeometryResourcesAfterShadow,
      ...(fogParamsResource === undefined ? [] : [fogParamsResource]),
      ...(fogIntegratedResource === undefined ? [] : [fogIntegratedResource]),
      ...(fogRgbIntegrated===undefined?[]:[fogRgbIntegrated]),
      ...(fogRgbExtinction===undefined?[]:[fogRgbExtinction]),
      ...(sharedShadowVolumeToken === undefined ? [] : [sharedShadowVolumeToken])
    ]) {
      if (id !== undefined && id !== null) {
        transparent.read(id);
      }
    }
    if (vtFeedback !== undefined) {
      vtFeedback = transparent.write(vtFeedback);
    }
  }
  if (vtFeedback !== undefined && !hasSeparateTranslucency && !hasRefractiveTransmission) {
    const finish = graph.withStage(
      hasOit ? "transparency" : "surface",
      "VirtualTexture",
      () =>
        graph.add("VT/feedback finalize and delayed readback", nativeFrame, (data, resources, context) => {
          if (data.bindings.finalizeVirtualTexture) {
            const frame = data.bindings;
            const useHwFold = hwVtFeedbackIds !== undefined && shouldRunHwVtFeedbackFor(frame);
            frame.virtualTextures!.finishFeedback(
              context.encoder as GPUCommandContext,
              useHwFold
                ? {
                    idsView: resolveTextureView(resources.get(hwVtFeedbackIds)),
                    width: hwVtFeedbackW,
                    height: hwVtFeedbackH
                  }
                : undefined
            );
          }
        })
    );
    for (const resource of vtResources) finish.read(resource);
    if (hwVtFeedbackIds !== undefined) finish.read(hwVtFeedbackIds);
    finish.write(vtFeedback);
    finish.make_side_effect();
  }
  const finalTemporal =
    (oit || cloudProducts) && temporalMask !== null
      ? {
          opaque: temporalMask,
          output: -1,
          transparency: -1
        }
      : undefined;
  const preFogGlassHdrInput = hasRefractiveTransmission && !aoTemporalPreview ? reflectedHdr : -1;
  let finalHdr = !plan.stages.includes("environment-resolve")
    ? reflectedHdr
    : graph.withStage("environment-resolve", "environment", () => {
        const source =
          request.environmentSource === "authored"
            ? graph.import_resource(
                "authored-background-radiance-mips",
                { kind: "imported" },
                bind(
                  "authored-background-radiance-mips",
                  (bindings) => bindings.view.environment.lights.authoredIbl.backgroundTexture
                )
              )
            : undefined;
        const envSkyOnlyInPlace =
          usesDeferred &&
          !hasOit &&
          // Glass also reads the frozen pre-composite HDR version. An in-place
          // sky write would alias that older input with the final sky product.
          !hasRefractiveTransmission &&
          !finalTemporal &&
          !cloudProducts &&
          !request.fog &&
          !request.hasGroundCover &&
          !request.hasImpostors &&
          (!request.physicalEnvironment || request.aerialPerspective === false);
        return owners.environmentResolve.addToGraph(graph, {
          scene: reflectedHdr,
          depth: sceneDepth,
          camera: cameraBuffer,
          preExposure: gpuPreviousExposure,
          source,
          environment: physicalEnvironmentSun,
          transmittance: atmosphereEnvironment,
          skyView: opticalSkyView,
          aerialPerspective: envSkyOnlyInPlace ? undefined : ensureOpticalAerial(),
          fog:
            request.fog &&
            fogParamsResource !== undefined &&
            fogIntegratedResource !== undefined &&
            opticalSkyIrradiance !== undefined
              ? {
                  parameters: fogParamsResource,
                  integrated: fogIntegratedResource,
                  ...(fogRgbIntegrated!==undefined?{integratedTransmittance:fogRgbIntegrated}:{}),
                  skyIrradiance: opticalSkyIrradiance
                }
              : undefined,
          width: request.internalWidth,
          height: request.internalHeight,
          oit,
          clouds: cloudProducts
            ? { ...cloudProducts, selection: bind("cloud-selection", (f) => f.environment!.clouds!) }
            : undefined,
          temporal: finalTemporal,
          settings: bind("environment-resolve-settings", (bindings) => bindings.authoredBackground!),
          startupOptical: bind("startup-optical-environment", (bindings) => bindings),
          skyOnlyInPlace: envSkyOnlyInPlace
        });
      });
  let opticalVirtualMotionId: ResourceId | null = null;
  let opticalVmotionOwnerRef: { readonly owner?: { readonly lastOpticalVirtualMotionPopulated: boolean } } | null = null;
  if (hasRefractiveTransmission && !aoTemporalPreview) {
    const emitOpticalVmotion = temporalPolicy !== "bypass";
    if (emitOpticalVmotion) {
      opticalVmotionOwnerRef = bind("optical-vmotion-owner", (bindings) => ({
        owner: bindings.solidGlassRefractionOwner
      }));
    }
    const glassOpaqueHdrInput = finalHdr;
    let glassGbufId = -1;
    let glassDepthId = -1;
    let glassOpticalClosureId = -1;
    // FrameProgram structuralKey separates production sceneLightingField from
    // revert.transport-lumen-field so the reference graph allocates zero
    // optical closure attachment VRAM and pins no unused resources.
    const currentSceneLighting = () => sceneLightingField && captureSceneFieldCandidate();
    const currentRasterClosureReady = (f: SceneFrameBindings) =>
      currentSceneLighting() &&
      Boolean(f.runtime.nativeMaterials?.publication.rasterOpticalSourceBuffer) &&
      f.runtime.nativeMaterials!.publication.transparentRoutes.every(
        (route) => !route.refractive || Boolean(route.refractiveClosure)
      );
    let solidGlassHdrId = -1;
    const glassGbufNode = graph.withStage("environment-resolve", "SolidGlassFrontGBuffer", () =>
      graph.add("Transparency/RefractiveFrontGBuffer", nativeFrame, (data, resources, context) => {
        const f = data.bindings;
        if (f.hasVisibleRefractiveSurface === false) {
          return;
        }
        const command = context.encoder as GPUCommandContext;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const glassGbuf = texture(glassGbufId);
        const glassDepth = texture(glassDepthId);
        const opaqueDepth = texture(sceneDepth);
        const encoded = owners.transparency.encodeRefractiveFrontGbuf(command, {
          geometry: nativeWinnerGeometry(
            f.job.prepared.execution.transparent ?? f.job.prepared.execution,
            f.runtime
          ),
          capacity: f.job.prepared.execution.transparent!.capacity.refs,
          execution: f.job.prepared.execution.transparent!,
          publication: f.runtime.nativeMaterials!.publication,
          camera: resources.get(cameraBuffer) as GPUBuffer,
          preExposure: resources.get(gpuPreviousExposure) as GPUBuffer,
          frameIndex: f.frameIndex,
          lightingDiagnostic:
            PHYSICAL_LIGHTING_DIAGNOSTICS[
              f.view.environment.scene.physical_environment.lightingDiagnostic
            ],
          worldToUnit: f.view.environment.scene.physical_environment.worldToUnit,
          opaqueDepth,
          glassGbuf,
          glassDepth,
          glassOpticalClosure:glassOpticalClosureId>=0&&currentRasterClosureReady(f)?texture(glassOpticalClosureId):undefined,
          virtualFeedback: f.virtualTextures?.frameFeedback
        });
        f.startupOpticalReceipt?.produce("glass", command, [glassGbuf, glassDepth], encoded, "refractive front not encoded");
        f.job.prepared.execution.transparent?.publishDemandFeedback(
          command,
          f.job.streamingRuntime,
          f.job.demandFrameIndex,
          transparentDemandContext(f.job.demandContext),
          f.job.runtime.scene
        );
      })
    );
    glassGbufId = glassGbufNode.create("Transparency/refractive front G-Buffer", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "rgba32uint",
      domain: "internal-full",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    glassDepthId = glassGbufNode.create("Transparency/refractive front depth", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "depth32float",
      domain: "internal-full",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    if (sceneLightingField) {
      glassOpticalClosureId = glassGbufNode.create("Transparency/current Native optical closure", {
        kind: "transient_texture",
        width: request.internalWidth,
        height: request.internalHeight,
        format: "rgba32uint",
        domain: "internal-full",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
    }
    for (const id of [
      sceneDepth,
      cameraBuffer,
      gpuPreviousExposure,
      result.frame.meshletWork.records,
      frameInstancesAfterShadow,
      result.frame.frameGeometry,
      vertexPayload,
      virtualMetadata,
      ...(virtualBanks ?? []),
      ...vtResources,
      ...transparentGeometryResourcesAfterShadow
    ]) {
      if (id !== undefined && id !== null) {
        glassGbufNode.read(id);
      }
    }
    if (vtFeedback !== undefined) {
      vtFeedback = glassGbufNode.write(vtFeedback);
    }

    const solidGlassNode = graph.withStage("environment-resolve", "SolidGlassRefraction", () =>
      graph.add("Transparency/SolidGlassRefract", nativeFrame, (data, resources, context) => {
        const f = data.bindings;
        const command = context.encoder as GPUCommandContext;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const opaqueHdr = texture(glassOpaqueHdrInput);
        const outputHdr = texture(solidGlassHdrId);
        if (f.hasVisibleRefractiveSurface === false) {
          f.solidGlassRefractionOwner?.markOpticalVirtualMotionUnused();
          command.gpu_encoder.copyTextureToTexture(
            { texture: opaqueHdr },
            { texture: outputHdr },
            [request.internalWidth, request.internalHeight, 1]
          );
          return;
        }
        let reflVmotionTex: GPUTexture | null = null;
        if (reflectionsActive && reflectionState >= 0) {
          const reflOwner = resources.get(reflectionState) as {
            readonly frame?: { readonly resolved?: { readonly virtualMotion?: GPUTexture } };
            readonly lastProducts?: { readonly virtualMotion?: GPUTexture } | null;
          } | null;
          reflVmotionTex = reflOwner?.lastProducts?.virtualMotion ?? reflOwner?.frame?.resolved?.virtualMotion ?? null;
        }
        const opticalVmotionOutTex =
          opticalVirtualMotionId !== null ? texture(opticalVirtualMotionId) : null;
        const preFogOpaqueHdr = preFogGlassHdrInput >= 0 ? texture(preFogGlassHdrInput) : opaqueHdr;
        const glassGbuf = texture(glassGbufId);
        const glassDepth = texture(glassDepthId);
        const opaqueDepth = texture(sceneDepth);
        const pe = f.view.environment.scene.physical_environment;
        const sunDir: readonly [number, number, number] = [
          pe.sunDirectionWorld[0]!,
          pe.sunDirectionWorld[1]!,
          pe.sunDirectionWorld[2]!
        ];
        const sunActive = pe.solarEnabled && sunDir[1] > -0.15;
        const sunIrr =
          pe.source === "physical"
            ? physicalGroundSunIrradiance(pe.sunIrradiance, sunDir[1])
            : ([pe.sunIrradiance[0]!, pe.sunIrradiance[1]!, pe.sunIrradiance[2]!] as const);
        const shvView = f.sharedShadowVolumeOwner?.currentView ?? null;
        const shvParams = f.sharedShadowVolumeOwner?.paramsBuffer ?? null;
        const fogInputs =
          f.fog?.enabled && f.fogOwner && f.environment
            ? {
                parameters: f.fog.parametersBuffer,
                environment: f.environment.parameters,
                scatter3d: f.fog.scatterView,
                integrated3d:f.fog.integratedView,
                scatterExtinction3d:f.fog.scatterExtinctionView,
                integratedTransmittance3d:f.fog.integratedTransmittanceView,
                incidentBuffer:fogDirectionalIncident===undefined?null:resources.get(fogDirectionalIncident) as GPUBuffer,
                transmittanceLut: f.environment.luts.views.transmittance,
                skyIrradianceLut: f.environment.luts.views.irradiance,
                skyViewLut:f.environment.atmosphereView?.skyView??f.environment.luts.views.worldSkyView
              }
            : null;
        const sharcLookup = f.gi?.owner.reflectionWorldFallback?.surfaceCache.lookupResources ?? null;
        const sharcInputs =
          sharcLookup !== null
            ? {
                keys: sharcLookup.keys,
                life: sharcLookup.life,
                geometry: sharcLookup.geometry,
                indirect: sharcLookup.indirect,
                worldUniform: sharcLookup.worldUniform
              }
            : null;
        const glassReferenceCamera=[f.camera.worldMatrix[12]!,f.camera.worldMatrix[13]!,f.camera.worldMatrix[14]!] as const;
        const glassOrthographic=Math.abs(f.view.gpu_camera_state.projectionMatrix[15]!)>1e-8;
        const primaryVacuumQualified=!glassOrthographic&&f.secondaryMediumBounds?.complete===true&&f.secondaryMediumBounds.boxes.every(b=>glassReferenceCamera.some((x,i)=>x<b.min[i]!||x>b.max[i]!));
        const encoded =
          f.solidGlassRefractionOwner?.encode({
            requireSharedTransport: true,
            sharedTransport:
              f.secondaryTransport && f.worldQuery
                ? {
                    owner: f.secondaryTransport,
                    worldQuery: f.worldQuery,
                    lights: f.view.environment.lights,
                    lightGrid: f.gi?.owner.currentLocalLightGrid ?? null,
                    ...secondaryEnvironmentFor(f, request.environmentSource),
                    cache: sharcLookup,
                    physicalChartCache:
                      f.gi?.owner.currentPhysicalChartResources(command) ?? null,
                    visibilityEnabled: f.forwardVisibilityEnabled !== false,
                    frameIndex: f.frameIndex,
                    referenceCamera: glassReferenceCamera,
                    fog: f.fog ?? null,
                    mediumEnabled: f.fog?.enabled === true,
                    lightingField: currentSceneLighting()
                      ? (f.gi?.owner.currentLightingFieldResources(command) ?? null)
                      : null,
                    visibleLighting: null,
                    broadWorld: f.gi?.owner.currentBroadTraceWorld(command) ?? null,
                    broadUncertainRisk:
                      f.gi?.owner.currentBroadUncertainRisk(command) ?? undefined,
                    allSceneBounds: f.gi?.owner.currentAllSceneBounds(command) ?? undefined,
                    opticalClosure:
                      glassOpticalClosureId >= 0 && currentRasterClosureReady(f)
                        ? texture(glassOpticalClosureId)
                        : undefined,
                    rasterOpticalSourceBuffer: currentRasterClosureReady(f)
                      ? (f.runtime.nativeMaterials?.publication.rasterOpticalSourceBuffer ??
                        undefined)
                      : undefined,
                    descriptorHeap: nativeWinnerGeometry(
                      f.job.prepared.execution.transparent ?? f.job.prepared.execution,
                      f.runtime
                    ).residentClusters,
                    sourceInstances: resources.get(instances) as GPUBuffer,
                    orthographic: glassOrthographic,
                    primaryVacuumQualified,
                    uniformOpticalSurfaceSlots:
                      captureAmortizationOff("candidate.transport-current-glass-pilots") &&
                      !f.startupOpticalQualificationRequired
                        ? (f.runtime.nativeMaterials?.secondaryUniformOpticalSurfaceSlots ??
                          undefined)
                        : undefined,
                    allowPhysicalChart:
                      captureAmortizationOff("candidate.transport-physical-chart") &&
                      (f.startupOpticalQualificationRequired !== true ||
                        f.startupOrdinaryOpticalDomains?.glass === true),
                    currentAuthoredOpticalContent:
                      f.runtime.nativeMaterials?.currentAuthoredOpticalContent === true,
                    mediumBounds: f.secondaryMediumBounds
                  }
                : undefined,
            command,
            width: request.internalWidth,
            height: request.internalHeight,
            inverseViewProjection: f.view.gpu_camera_state.view_projection_matrix_inverse,
            viewProjection: f.view.gpu_camera_state.viewProjectionMatrix,
            cameraPosition: [
              f.camera.worldMatrix[12]!,
              f.camera.worldMatrix[13]!,
              f.camera.worldMatrix[14]!
            ],
            preExposure: f.preExposure.multiplier,
            sunDirection: sunDir,
            sunActive,
            sunIrradiance: sunIrr,
            glassGbuf,
            glassDepth,
            opaqueHdr,
            preFogOpaqueHdr,
            opaqueDepth,
            outputHdr,
            skySpecIbl: f.environment?.ibl?.views.specular ?? null,
            skyDiffIbl: f.environment?.ibl?.views.diffuse ?? null,
            skyScale: 1.0,
            sharedShadow:
              shvView !== null && shvParams !== null ? { view: shvView, params: shvParams } : null,
            shadowQuery: resolveInlineQuery(f),
            shadowOpticsBuffer: f.worldQuery?.shadowOpticsBuffer ?? f.runtime.nativeMaterials?.publication.shadowOpticsBuffer ?? null,
            coverageMaterials: resolveCoverageMaterials(f),
            hasMaskedMaterials: f.runtime.nativeMaterials?.hasMask === true,
            fog: fogInputs,
            sharc: sharcInputs,
            // The actual published per-kind identities/radiometry, not the old camera-ranked caustic shortlist.
            lightCollection: f.view.environment.lights,
            maxActiveTilesHint: f.maxVisibleRefractiveTilesHint,
            maxReceiverPixelsHint:boundGlassReceiverPixels(f.runtime,f.job.prepared.execution.graphics.gpu_scene_if_created,f.view.gpu_camera_state.viewProjectionMatrix,request.internalWidth,request.internalHeight,Boolean(request.hasGroundCover||request.hasImpostors||surfaceWeatherUniform!==undefined))??undefined,
            nestedColsMask: f.multiSlabRefractiveColsMask,
            hasMultipleRefractives: f.hasMultipleRefractives,
            revertGlassImprovements: captureAmortizationOff("revert.m5-glass-refraction"),
            transmissionTermsBuffer: owners.environmentResolve.liveTransmissionTermsBuffer,
            prevViewProjection: f.view.gpu_previous_camera_state.viewProjectionMatrix,
            unjitteredViewProjection:f.unjitteredViewProj??f.view.gpu_camera_state.viewProjectionMatrix,
            enableStaticOpticalHistory:captureAmortizationOff("transport.enable-static-optical-history"),
            reflectionVirtualMotion: reflVmotionTex,
            opticalVirtualMotionOut: opticalVmotionOutTex,
            revertOpticalVmotion: captureAmortizationOff("revert.m6-optical-vmotion")
          }) ?? false;
        const glassTask = f.secondaryTransport?.lastDomainReceipts.get("glass");
        const curGlass = glassTask?.commandId === command.id ? glassTask : undefined;
        const glassUnsupported = curGlass?.taskState === "unsupported-capability";
        const glassInvalid = curGlass?.taskState === "invalid-input";
        const historyCandidate=f.solidGlassRefractionOwner?.lastOpticalPendingEvidence?.historyCandidate===true;
        const glassConsumeQual = glassInvalid
          ? "invalid"
          : glassUnsupported
            ? "unsupported"
            : encoded
              ? historyCandidate?"provisional-approx":"exact-complete"
              : "pending";
        f.startupOpticalReceipt?.consume(
          "glass",
          "resolve",
          command,
          [glassGbuf, glassDepth],
          encoded && !glassUnsupported && !glassInvalid,
          curGlass?.reason ?? "glass optical resolve skipped/copied opaque",
          glassConsumeQual
        );
        if (encoded && !glassUnsupported && !glassInvalid && f.startupOpticalReceipt?.wants("glass")) {
          const evidence = f.solidGlassRefractionOwner?.lastOpticalPendingEvidence;
          const pending = f.solidGlassRefractionOwner?.lastOpticalPendingBuffer;
          const qualified =
            evidence?.countBuffer &&
            evidence.commandId === command.id &&
            evidence.countBuffer.size >= 16 &&
            evidence.buffer.size >= 20
              ? readQualifiedCounterSlices(command, "Startup glass GPU qualification", [
                  { source: evidence.countBuffer, offset: 0, wordCount: 4 },
                  { source: evidence.buffer, offset: 0, wordCount: 5 }
                ]).then((words) => {
                  if (!words || words.length < 9) {
                    f.secondaryTransport?.resolveDomainGpuQualification(command, "glass", false, {
                      reason: "glass GPU counter readback unavailable"
                    });
                    return false;
                  }
                  // Producer publishes compact *fresh pixel demand*, not tile
                  // envelope capacity. An all-reconstructed frame still has
                  // actual glass receivers; unserved fresh pixels are debt.
                  const freshPixels=words[0]!;
                  const actualPixels=words[1]!;
                  const overflowPixels=words[2]!;
                  const reusedPixels=words[3]!;
                  const totalUnfinished=words[4]!;
                  const completedPixels=words[5]!;
                  const continuationSurvivors=words[6]!;
                  const reuseReceipt=words[7]!;
                  const provisionalPixels=words[8]!;
                  const receiverClosed=freshPixels+reusedPixels===actualPixels&&
                    completedPixels+totalUnfinished===freshPixels&&overflowPixels<=totalUnfinished&&reusedPixels===reuseReceipt&&
                    continuationSurvivors<=totalUnfinished-overflowPixels&&provisionalPixels<=completedPixels;
                  const continuationPixels=Math.min(totalUnfinished,continuationSurvivors);
                  const pendingPixels=Math.max(0,totalUnfinished-continuationPixels);
                  const exact=receiverClosed&&totalUnfinished===0&&continuationSurvivors===0&&reusedPixels===0&&completedPixels===actualPixels&&provisionalPixels===0&&(!historyCandidate||actualPixels===0);
                  const reconstructed=(historyCandidate||reusedPixels>0||provisionalPixels>0)&&receiverClosed&&totalUnfinished===0&&continuationSurvivors===0&&actualPixels>0;
                  const ok=exact;
                  const reason=!receiverClosed?"glass fresh/reused/overflow ownership did not close":reconstructed?"provisional current chart/qualified-domain optical distribution (actual completed subset verified)":ok
                    ? null
                    : continuationPixels > 0 && pendingPixels === 0
                      ? "glass continuation rays survived service wave envelope"
                      : "actual glass optical path pending";
                  f.secondaryTransport?.resolveDomainGpuQualification(command, "glass", ok, {
                    gpuActualWorkCount: actualPixels,
                    gpuCompletedCount: completedPixels,
                    gpuPendingCount: pendingPixels,
                    gpuContinuationCount: continuationPixels,
                    terminalQualification:
                      actualPixels === 0
                        ? SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO
                        : SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE,
                    reason
                  });
                  return ok ? {ok:true,actualDemand:actualPixels>0} : { ok: false, failureQualification: reconstructed?"provisional-approx" as const:"pending" as const, reason: reason ?? undefined };
                })
              : curGlass !== undefined
                ? Promise.resolve().then(() => {
                    f.secondaryTransport?.resolveDomainGpuQualification(command, "glass", false, {
                      reason: "glass GPU actual work and completion counters unavailable"
                    });
                    return false;
                  })
                : pending
                  ? qualifyCounterZero(command, pending)
                  : Promise.resolve(false);
          f.startupOpticalReceipt.qualifyGpu(
            "glass",
            command,
            qualified,
            "actual glass optical path pending"
          );
        }
        if (f.worldQuery) f.startupOpticalReceipt?.consume("world", "glass", command, [f.worldQuery], encoded && resolveInlineQuery(f) !== null);
        if (!encoded) {
          command.gpu_encoder.copyTextureToTexture(
            { texture: opaqueHdr },
            { texture: outputHdr },
            [request.internalWidth, request.internalHeight, 1]
          );
        }
      })
    );
    solidGlassHdrId = solidGlassNode.create("Transparency/solid glass HDR", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "rgba16float",
      domain: "internal-full",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST
    });
    if (emitOpticalVmotion) {
      opticalVirtualMotionId = solidGlassNode.create("Transparency/optical virtual motion", {
        kind: "transient_texture",
        width: request.internalWidth,
        height: request.internalHeight,
        format: "rgba16float",
        domain: "internal-full",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
    }
    for (const id of [
      glassGbufId,
      glassDepthId,
      ...(glassOpticalClosureId>=0?[glassOpticalClosureId]:[]),
      ...(visibleIncidentToken!==undefined?[visibleIncidentToken,result.frame.visibilityKey,deferredGbufToken!]:[]),
      glassOpaqueHdrInput,
      ...(preFogGlassHdrInput >= 0 && preFogGlassHdrInput !== glassOpaqueHdrInput ? [preFogGlassHdrInput] : []),
      ...(reflectionsActive && reflectionState >= 0 ? [reflectionState] : []),
      sceneDepth,
      cameraBuffer,
      gpuPreviousExposure,
      physicalEnvironmentSun,
      atmosphereEnvironment,
      opticalSkyIrradiance,
      surfaceEnvironment?.specular,
      ...(fogParamsResource === undefined ? [] : [fogParamsResource]),
      ...(fogIntegratedResource === undefined ? [] : [fogIntegratedResource]),
      ...(fogRgbIntegrated===undefined?[]:[fogRgbIntegrated]),
      ...(fogRgbExtinction===undefined?[]:[fogRgbExtinction]),
      ...(fogDirectionalIncident===undefined?[]:[fogDirectionalIncident]),
      ...(sharedShadowVolumeToken === undefined ? [] : [sharedShadowVolumeToken]),
      instances,
      // The transparent instance allocation is versioned in-place by light-view
      // Geometry. All downstream glass consumers must observe that publication;
      // reading the obsolete version here creates a real anti-dependency cycle.
      ...transparentGeometryResourcesAfterShadow
    ]) {
      if (id !== undefined && id !== null) {
        solidGlassNode.read(id);
      }
    }
    if (vtFeedback !== undefined) {
      vtFeedback = solidGlassNode.write(vtFeedback);
    }
    finalHdr = solidGlassHdrId;
  }
  if (vtFeedback !== undefined && hasRefractiveTransmission && !hasSeparateTranslucency) {
    const finish = graph.withStage("environment-resolve", "VirtualTexture", () =>
      graph.add("VT/feedback finalize and delayed readback", nativeFrame, (data, resources, context) => {
        if (data.bindings.finalizeVirtualTexture) {
          const frame = data.bindings;
          const useHwFold = hwVtFeedbackIds !== undefined && shouldRunHwVtFeedbackFor(frame);
          frame.virtualTextures!.finishFeedback(
            context.encoder as GPUCommandContext,
            useHwFold
              ? {
                  idsView: resolveTextureView(resources.get(hwVtFeedbackIds)),
                  width: hwVtFeedbackW,
                  height: hwVtFeedbackH
                }
              : undefined
          );
        }
      })
    );
    for (const resource of vtResources) finish.read(resource);
    if (hwVtFeedbackIds !== undefined) finish.read(hwVtFeedbackIds);
    finish.write(vtFeedback);
    finish.make_side_effect();
  }
  let reconstructionInput = finalHdr;
  let reconstructionExposure = gpuPreviousExposure;
  let reconstructionPriorExposure = gpuPriorExposure;
  if (aoTemporalPreview) {
    // This is a diagnostic color input, not an AO history. Its exposure is
    // exactly one; scene metering below continues to observe real scene HDR.
    reconstructionInput = graph.withStage("debug-view", "ao-temporal-input", () =>
      owners.debug.addToGraph(
        graph,
        RenderDebugViewValue.AmbientOcclusion,
        {
          visibilityKey: result.frame.visibilityKey,
          packedVisibility: null,
          depth: sceneDepth,
          ambientOcclusion: null,
          aoConsumer: "off",
          velocity: null,
          gPbr: null,
          gNormal: null,
          gAlbedo: null,
          gEmissive: null,
          surfaceFlags: null,
          temporalMask: null,
          indirectDiffuse: null,
          indirectSpecular: null,
          linearHdr: null
        },
        request.internalWidth,
        request.internalHeight
      )
    );
    const unit = graph.add("AO preview/unit exposure", {}, (_data, resources, context) => {
      (context.encoder as GPUCommandContext).writeBuffer(
        resources.get(unitExposure) as GPUBuffer,
        0,
        new Float32Array([1]).buffer,
        0,
        4
      );
    });
    const unitExposure = unit.create("AO preview/unit exposure", {
      kind: "transient_buffer",
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    reconstructionExposure = unitExposure;
    reconstructionPriorExposure = unitExposure;
    assertTextureProduct(plan, graph, "ao-preview-radiance", reconstructionInput);
  }
  let reconstructedRadiance = reconstructionInput;
  let postTaaDepth: ResourceId = sceneDepth;
  if (temporalPolicy === "native" || temporalPolicy === "upscale") {
    reconstructedRadiance = graph.withStage("native-taa", "NativeTaa", () =>
      initial.nativeTaa.addToGraph(
        graph,
        {
          color: reconstructionInput,
          depth: sceneDepth,
          previousDepth: previousDepthId!,
          seed,
          response: inlineTemporalClassify ? reactive : undefined,
          identity,
          previousIdentity: inlineTemporalClassify ? previousIdentity : undefined,
          seedView,
          instanceRevs,
          sourceInstances: instances,
          reactiveMask: inlineTemporalClassify ? null : (finalTemporal?.output ?? temporalMask!),
          transparencyMask: finalTemporal?.transparency ?? null,
          transparentReceiver: oit?.receiver,
          reflectionState: reflectionsActive && reflectionState >= 0 ? reflectionState : undefined,
          opticalVirtualMotion: opticalVirtualMotionId,
          isOpticalVirtualMotionPopulated:
            opticalVmotionOwnerRef !== null
              ? () => opticalVmotionOwnerRef!.owner?.lastOpticalVirtualMotionPopulated === true
              : undefined,
          preExposure: reconstructionExposure,
          priorExposure: reconstructionPriorExposure,
          width: result.frame.domain.width,
          height: result.frame.domain.height,
          outputWidth: request.outputWidth,
          outputHeight: request.outputHeight,
          inlineClassify: inlineTemporalClassify,
          temporalSeed: owners.temporalSeed,
          bindSeed
        },
        (name, resolve) => bind(`native-taa/${name}`, (bindings) => resolve(bindings.nativeTaa))
      )
    );
    // A new resource version (impostor writes) is not a new physical depth backing.
    // Only GroundCover's distinct transient backing requires a history copy;
    // branching a write from the old persistent version creates a dependency cycle.
    if (graph.getResourceNode(sceneDepth).resource_id !== graph.getResourceNode(result.frame.depth).resource_id) {
      const syncDepthNode = graph.withStage("native-taa", "NativeTaa", () =>
        graph.add("Temporal/sync depth history", nativeFrame, (data, resources, context) => {
          const frame = data.bindings;
          const command = context.encoder as GPUCommandContext;
          const src = resources.get(sceneDepth) as GPUTexture & { gpu_texture?: GPUTexture };
          const dst = frame.depth.gpu_texture;
          const srcTex = src?.gpu_texture ?? src;
          if (srcTex && dst && srcTex !== dst) {
            command.gpu_encoder.copyTextureToTexture(
              { texture: srcTex },
              { texture: dst },
              [request.internalWidth, request.internalHeight, 1]
            );
          }
        })
      );
      syncDepthNode.read(sceneDepth);
      syncDepthNode.read(reconstructedRadiance);
      postTaaDepth = syncDepthNode.write(result.frame.depth);
      syncDepthNode.make_side_effect();
    }
  }
  if (hasSeparateTranslucency && !aoTemporalPreview) {
    const separateOpaqueInput = reconstructedRadiance;
    const isUpscaled =
      request.internalWidth !== request.outputWidth || request.internalHeight !== request.outputHeight;
    const preserveTaaHistory = temporalPolicy !== "bypass";
    // Always render Separate Translucency into an internal-res buffer with the exact jittered
    // camera whenever TAA/TSR is active (1.0x or <1.0x) so depth testing matches jittered sceneDepth
    // with zero +-0.5 px Z-clipping shimmer, then unjitter-composite onto immutable Post-TAA HDR
    // with M6 §2.6 3D MV reprojection + depth occlusion + multi-layer velocity-variance conflict guard.
    const useSeparateBuffer = isUpscaled || preserveTaaHistory;
    let separateTargetId = -1;
    let separateVelAccumId = -1;
    let separateDepthMaxId = -1;
    let postTranslucencyHdrId = -1;
    const separateNode = graph.withStage("separate-translucency", "NativeTransparency", () =>
      graph.add("Transparency/separate translucency", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const command = context.encoder as GPUCommandContext;
        const texture = (id: ResourceId): GPUTexture => {
          const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return value.gpu_texture ?? value;
        };
        const entries = buildTransparencyLightingEntries(frame, resources);
        const targetTex = useSeparateBuffer
          ? texture(separateTargetId)
          : texture(separateOpaqueInput);
        owners.transparency.encodeSeparateTranslucency(command, {
          geometry: nativeWinnerGeometry(
            frame.job.prepared.execution.transparent ?? frame.job.prepared.execution,
            frame.runtime
          ),
          capacity: frame.job.prepared.execution.transparent!.capacity.refs,
          execution: frame.job.prepared.execution.transparent!,
          publication: frame.runtime.nativeMaterials!.publication,
          camera: resources.get(cameraBuffer) as GPUBuffer,
          unjitteredViewProj: undefined,
          preExposure: resources.get(gpuPreviousExposure) as GPUBuffer,
          frameIndex: frame.frameIndex,
          lightingDiagnostic:
            PHYSICAL_LIGHTING_DIAGNOSTICS[
              frame.view.environment.scene.physical_environment.lightingDiagnostic
            ],
          worldToUnit: frame.view.environment.scene.physical_environment.worldToUnit,
          depth: texture(sceneDepth),
          colorTarget: targetTex,
          velAccumTarget: useSeparateBuffer ? texture(separateVelAccumId) : undefined,
          depthMaxTarget: useSeparateBuffer ? texture(separateDepthMaxId) : undefined,
          temporalViewBuffer: resources.get(seedView) as GPUBuffer,
          clearTarget: useSeparateBuffer,
          forwardIncident:{
            enabled:request.globalIllumination!==undefined||frame.forwardShadowDemand===true,
            indirectEnabled:request.globalIllumination!==undefined,
            visibilityEnabled:frame.forwardVisibilityEnabled!==false,
            directQualified:frame.forwardShadowDemand===true||frame.forwardVisibilityEnabled===false||!frame.view.environment.lights.hasShadowedLocalSources,
            worldQuery:frame.worldQuery??null,gi:frame.gi??null,
            lights:frame.view.environment.lights,
            mediumBounds:frame.secondaryMediumBounds,fog:frame.fog??null,mediumEnabled:frame.fog?.enabled===true,sourceEnvironment:secondaryEnvironmentFor(frame,request.environmentSource),
            referenceCamera:[frame.camera.worldMatrix[12]!,frame.camera.worldMatrix[13]!,frame.camera.worldMatrix[14]!],
            qualification:frame.startupOpticalReceipt?.wants("separate") ? result=>{
              const receipt=frame.startupOpticalReceipt!,cmd=context.encoder as GPUCommandContext;
              receipt.qualifyGpu("separate",cmd,result,"actual transparent receiver incident support pending");
              if((request.globalIllumination!==undefined||frame.forwardShadowDemand===true)&&frame.worldQuery){
                receipt.consume("world","forwardSeparate",cmd,[frame.worldQuery],frame.worldQuery.ready&&frame.worldQuery.epochsConsistent);
                receipt.qualifyGpu("world",cmd,result,"actual transparent world receiver unresolved");
              }
            } : undefined
          },
          lightingEntries: entries,
          virtualFeedback: frame.virtualTextures?.frameFeedback
        });
        if(frame.startupOpticalReceipt?.wants("separate")){
          const fwdTask = frame.secondaryTransport?.lastDomainReceipts.get("forward-incident");
          const curFwd = fwdTask?.commandId === command.id ? fwdTask : undefined;
          const fwdUnsupported = curFwd?.taskState === "unsupported-capability";
          const fwdInvalid = curFwd?.taskState === "invalid-input";
          const sepQual = fwdInvalid
            ? "invalid"
            : fwdUnsupported
              ? "unsupported"
              : "exact-complete";
          const sepValid = !fwdUnsupported && !fwdInvalid;
          frame.startupOpticalReceipt.produce("separate",command,[targetTex],sepValid,curFwd?.reason??null,sepQual);
          frame.startupOpticalReceipt.consume("separate","compose",command,[targetTex],sepValid,curFwd?.reason??null,sepQual);
        }
        frame.job.prepared.execution.transparent?.publishDemandFeedback(
          command,
          frame.job.streamingRuntime,
          frame.job.demandFrameIndex,
          transparentDemandContext(frame.job.demandContext),
          frame.job.runtime.scene
        );
      })
    );
    if (useSeparateBuffer) {
      separateTargetId = separateNode.create("Transparency/separate translucency buffer", {
        kind: "transient_texture",
        width: request.internalWidth,
        height: request.internalHeight,
        format: "rgba16float",
        domain: "internal-full",
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC
      });
      separateVelAccumId = separateNode.create("Transparency/separate vel accum", {
        kind: "transient_texture",
        width: request.internalWidth,
        height: request.internalHeight,
        format: "rgba16float",
        domain: "internal-full",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      separateDepthMaxId = separateNode.create("Transparency/separate depth max", {
        kind: "transient_texture",
        width: request.internalWidth,
        height: request.internalHeight,
        format: "rg16float",
        domain: "internal-full",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
    }
    for (const id of [
      ...(useSeparateBuffer ? [] : [separateOpaqueInput]),
      cameraBuffer,
      seedView,
      sceneDepth,
      giField,
      giVisibility,
      giMeta,
      result.frame.meshletWork.records,
      frameInstancesAfterShadow,
      result.frame.frameGeometry,
      vertexPayload,
      gpuPreviousExposure,
      lightRecords,
      clusters?.parameters,
      clusters?.lookup,
      clusters?.data,
      lightingRanges,
      surfaceEnvironment?.diffuse,
      surfaceEnvironment?.specular,
      surfaceEnvironment?.dfg,
      vsmSamplingConstants,
      vsmAtlasDepth,
      vsmContentVersion,
      physicalEnvironmentSun,
      atmosphereEnvironment,
      ensureOpticalAerial(),
      opticalSkyIrradiance,
      virtualMetadata,
      ...(virtualBanks ?? []),
      ...vtResources,
      ...transparentGeometryResourcesAfterShadow,
      ...(fogParamsResource === undefined ? [] : [fogParamsResource]),
      ...(fogIntegratedResource === undefined ? [] : [fogIntegratedResource]),
      ...(fogRgbIntegrated===undefined?[]:[fogRgbIntegrated]),
      ...(fogRgbExtinction===undefined?[]:[fogRgbExtinction]),
      ...(sharedShadowVolumeToken === undefined ? [] : [sharedShadowVolumeToken])
    ]) {
      if (id !== undefined && id !== null) {
        separateNode.read(id);
      }
    }
    if (vtFeedback !== undefined) {
      vtFeedback = separateNode.write(vtFeedback);
    }
    if (useSeparateBuffer) {
      const compositeNode = graph.withStage("separate-translucency", "NativeTransparency", () =>
        graph.add("Transparency/separate composite", nativeFrame, (data, resources, context) => {
          const frame = data.bindings;
          const command = context.encoder as GPUCommandContext;
          const texture = (id: ResourceId): GPUTexture => {
            const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
            return value.gpu_texture ?? value;
          };
          const opaqueHdr = texture(separateOpaqueInput);
          const targetTex = texture(separateTargetId);
          const jitter = frame.frameJitter ?? [0, 0];
          owners.transparency.encodeSeparateComposite(command, {
            opaqueHdr,
            separateHdr: targetTex,
            separateVelAccum: texture(separateVelAccumId),
            separateDepthMax: texture(separateDepthMaxId),
            outputHdr: texture(postTranslucencyHdrId),
            jitterPx: jitter,
            jitterDeltaUv: frame.nativeTaa.preparedJitterDelta,
            preExposure: resources.get(reconstructionExposure) as GPUBuffer,
            priorExposure: resources.get(reconstructionPriorExposure) as GPUBuffer,
            unjitteredViewProj: frame.unjitteredViewProj,
            resetHistory: temporalPolicy === "bypass" || frame.restirReset === true
          });
          const liveTransTerms = owners.environmentResolve.liveTransmissionTermsBuffer;
          if (lightingTermsCaptureArmed() && liveTransTerms !== null) {
            owners.transparency.encodeSeparateTranslucencyTermsCapture(command, {
              opaqueHdr,
              separateHdr: targetTex,
              preExposure: resources.get(gpuPreviousExposure) as GPUBuffer,
              transmissionTermsBuffer: liveTransTerms,
              width: request.internalWidth,
              height: request.internalHeight
            });
          }
        })
      );
      postTranslucencyHdrId = compositeNode.create("Transparency/post-translucency HDR", {
        kind: "transient_texture",
        width: request.outputWidth,
        height: request.outputHeight,
        format: "rgba16float",
        domain: "output-full",
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.COPY_SRC
      });
      compositeNode.read(separateOpaqueInput);
      compositeNode.read(separateTargetId);
      compositeNode.read(separateVelAccumId);
      compositeNode.read(separateDepthMaxId);
      compositeNode.read(reconstructionExposure);
      compositeNode.read(reconstructionPriorExposure);
      compositeNode.read(gpuPreviousExposure);
      reconstructedRadiance = postTranslucencyHdrId;
    } else {
      reconstructedRadiance = separateNode.write(separateOpaqueInput);
    }
  }
  if (vtFeedback !== undefined && hasSeparateTranslucency) {
    const finish = graph.withStage("separate-translucency", "VirtualTexture", () =>
      graph.add("VT/feedback finalize and delayed readback", nativeFrame, (data, resources, context) => {
        if (data.bindings.finalizeVirtualTexture) {
          const frame = data.bindings;
          const useHwFold = hwVtFeedbackIds !== undefined && shouldRunHwVtFeedbackFor(frame);
          frame.virtualTextures!.finishFeedback(
            context.encoder as GPUCommandContext,
            useHwFold
              ? {
                  idsView: resolveTextureView(resources.get(hwVtFeedbackIds)),
                  width: hwVtFeedbackW,
                  height: hwVtFeedbackH
                }
              : undefined
          );
        }
      })
    );
    for (const resource of vtResources) finish.read(resource);
    if (hwVtFeedbackIds !== undefined) finish.read(hwVtFeedbackIds);
    finish.write(vtFeedback);
    finish.make_side_effect();
  }
  if (request.capturePhysicalComposite && request.debugView === RenderDebugViewValue.None && !request.bootstrapShading) {
    const composite = reconstructedRadiance;
    const capture = graph.add("Capture/physical.composite", nativeFrame, (data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const source = resources.get(composite) as GPUTexture & { gpu_texture?: GPUTexture };
      recordCaptureTap(command, "physical.composite", source.gpu_texture ?? source, data.bindings.presentCaptureFrameIndex ?? data.bindings.frameIndex);
      command.observeSubmission({
        submitted: () => commitCaptureTaps(["physical.composite"]),
        aborted: () => abortCaptureTaps(["physical.composite"]),
        failed: () => abortCaptureTaps(["physical.composite"])
      });
    });
    capture.read(composite);
    capture.make_side_effect();
  }
  const isUpscaling =
    request.internalWidth !== request.outputWidth ||
    request.internalHeight !== request.outputHeight;
  // M6 §2.5: Post-R5 / Pre-DoF dual-gated RCAS (C_t * snrConfidence, Scope 398).
  // Runs before Precipitation / DoF / MotionBlur / present.input so L2 post_translucency_hdr captures
  // exact production sharpening and DoF/MotionBlur are never oversharpened. 0 Pass / 0 B at 1:1 default.
  if (
    isUpscaling &&
    temporalPolicy !== "bypass" &&
    !aoTemporalPreview &&
    (request.debugView === RenderDebugViewValue.None || isNativeSurfaceOverlay(request.debugView))
  ) {
    const rcasInputHdr = reconstructedRadiance;
    const rcasStrengthRef = bind("edge-rcas-strength", (bindings) => ({
      resolve: () => bindings.postProcess?.filmFinish.rcasSharpness ?? 0.55
    }));
    reconstructedRadiance = graph.withStage("native-taa", "NativeTaa", () =>
      initial.nativeTaa.addEdgeRcasToGraph(
        graph,
        {
          inputHdr: rcasInputHdr,
          preExposure: reconstructionExposure,
          width: request.outputWidth,
          height: request.outputHeight,
          resolveStrength: () => rcasStrengthRef.resolve(),
          usePreExposure: true
        },
        (name, resolve) => bind(`native-taa-rcas/${name}`, (bindings) => resolve(bindings.nativeTaa))
      )
    );
  }
  if (request.precipitation && !aoTemporalPreview) {
    const reconstructedRadianceInput = reconstructedRadiance;
    const precipNode = graph.withStage("precipitation", "Precipitation", () =>
      graph.add(
        "Precipitation/Post-FSR3 simulate and render",
        bind("precipitation-frame", (bindings) => ({ bindings })),
        (data, resources, context) => {
          const f = data.bindings;
          if (!f.precipitation || !f.precipitationOwner) {
            return;
          }
          const colorRes = resources.get(reconstructedRadianceInput) as GPUTexture & { gpu_texture?: GPUTexture };
          const depthRes = resources.get(postTaaDepth) as GPUTexture & { gpu_texture?: GPUTexture };
          const preExpBuf = resources.get(gpuPreviousExposure) as GPUBuffer;
          f.precipitationOwner.encode(context.encoder as GPUCommandContext, f.precipitation, {
            colorTargetView: resolveTextureView(colorRes.gpu_texture ?? colorRes),
            sceneDepthView: resolveTextureView(depthRes.gpu_texture ?? depthRes),
            preExposureBuffer: preExpBuf,
            cloudParametersBuffer: f.environment?.clouds?.parameters,
            cloudBsmView: f.environment?.clouds?.bsm
          });
        }
      )
    );
    precipNode.read(reconstructedRadianceInput);
    precipNode.read(postTaaDepth);
    precipNode.read(gpuPreviousExposure);
    if (precipitationOcclusionDepth !== undefined) {
      precipNode.read(precipitationOcclusionDepth);
    }
    if (surfaceWeatherUniform !== undefined) {
      precipNode.read(surfaceWeatherUniform);
    }
    reconstructedRadiance = precipNode.write(reconstructedRadianceInput);
  }
  if (request.lightningBolt && !aoTemporalPreview) {
    const reconstructedRadianceInput = reconstructedRadiance;
    const boltNode = graph.withStage("lightning-bolt", "LightningBolt", () =>
      graph.add(
        "Lightning/Post-FSR3 forked bolt",
        bind("lightning-bolt-frame", (bindings) => ({ bindings })),
        (data, resources, context) => {
          const f = data.bindings;
          if (!f.lightningBolt || !f.lightningBoltOwner) {
            return;
          }
          const colorRes = resources.get(reconstructedRadianceInput) as GPUTexture & { gpu_texture?: GPUTexture };
          const depthRes = resources.get(postTaaDepth) as GPUTexture & { gpu_texture?: GPUTexture };
          const preExpBuf = resources.get(gpuPreviousExposure) as GPUBuffer;
          f.lightningBoltOwner.encode(context.encoder as GPUCommandContext, f.lightningBolt, {
            colorTargetView: resolveTextureView(colorRes.gpu_texture ?? colorRes),
            sceneDepthView: resolveTextureView(depthRes.gpu_texture ?? depthRes),
            preExposureBuffer: preExpBuf
          });
        }
      )
    );
    boltNode.read(reconstructedRadianceInput);
    boltNode.read(postTaaDepth);
    boltNode.read(gpuPreviousExposure);
    reconstructedRadiance = boltNode.write(reconstructedRadianceInput);
  }
  // Anchor P1 strict resolution-domain order: Post-FSR3/TAA -> Diaphragm DoF -> McGuire Motion Blur -> Radiometry -> LocalExposure -> Bloom -> Uber Present.
  if (request.depthOfFieldEnabled === true && owners.depthOfField !== undefined && !aoTemporalPreview) {
    const dofInput = reconstructedRadiance;
    reconstructedRadiance = graph.withStage("radiometry", "depthOfField", () =>
      owners.depthOfField!.addToGraph(graph, {
        scene: dofInput,
        depth: postTaaDepth,
        width: request.outputWidth,
        height: request.outputHeight,
        depthWidth: request.internalWidth,
        depthHeight: request.internalHeight,
        enabled: true,
        bindDynamic: bind("dof-post", (bindings) => ({
          settings: bindings.postProcess?.depthOfField,
          cameraNear: bindings.camera.near,
          cameraFar: bindings.camera.far,
          isInfiniteFar: bindings.camera.isInfiniteFar
        }))
      })
    );
  }
  if (request.motionBlurEnabled === true && owners.motionBlur !== undefined && !aoTemporalPreview) {
    const mbInput = reconstructedRadiance;
    reconstructedRadiance = graph.withStage("radiometry", "motionBlur", () =>
      owners.motionBlur!.addToGraph(graph, {
        scene: mbInput,
        depth: result.frame.depth,
        seed,
        identity,
        seedView,
        instanceRevs,
        sourceInstances: instances,
        width: request.outputWidth,
        height: request.outputHeight,
        depthWidth: request.internalWidth,
        depthHeight: request.internalHeight,
        seedWidth: request.internalWidth,
        seedHeight: request.internalHeight,
        enabled: true,
        bindDynamic: bind("motion-blur-post", (bindings) => ({
          settings: bindings.postProcess?.motionBlur,
          cameraNear: bindings.camera.near,
          cameraFar: bindings.camera.far,
          isInfiniteFar: bindings.camera.isInfiniteFar,
          actualFps: bindings.postProcessActualFps ?? 60,
          frameIndex: bindings.postProcessFrameIndex ?? bindings.frameIndex
        }))
      })
    );
  }
  const radiometry = graph.withStage("radiometry", "radiometry", () =>
    owners.radiometry.addToGraph(
      graph,
      {
        scene: aoTemporalPreview ? finalHdr : reconstructedRadiance,
        width: aoTemporalPreview ? request.internalWidth : request.outputWidth,
        height: aoTemporalPreview ? request.internalHeight : request.outputHeight,
        previousExposure: gpuPreviousExposure,
        priorExposure: gpuPriorExposure
      },
      bindRadiometry
    )
  );
  const localExposureActive =
    request.localExposureEnabled === true && owners.localExposure !== undefined && !aoTemporalPreview;
  const localExposureGrid = localExposureActive
    ? graph.withStage("bloom", "localExposure", () =>
        owners.localExposure!.addToGraph(graph, {
          scene: reconstructedRadiance,
          adaptedExposure: radiometry.adaptedExposure,
          preExposure: gpuPreviousExposure,
          width: request.outputWidth,
          height: request.outputHeight,
          enabled: true,
          bindDynamic: bind("local-exposure-post", (bindings) => ({
            settings: bindings.postProcess?.localExposure,
            displayExposure: bindings.displayExposure ?? 1.0
          }))
        })
      )
    : null;
  const bloomActive = request.bloomEnabled && !aoTemporalPreview;
  const bloomGlow = bloomActive
    ? graph.withStage("bloom", "bloom", () =>
        owners.bloom.addToGraph(graph, {
          scene: reconstructedRadiance,
          preExposure: gpuPreviousExposure,
          width: request.outputWidth,
          height: request.outputHeight,
          enabled: true,
          lensFlareEnabled: request.lensFlareEnabled === true,
          bindDynamic: bind("bloom-post", (bindings) => ({
            settings: bindings.postProcess?.bloom,
            lensFlareSettings: bindings.postProcess?.lensFlare
          }))
        })
      )
    : null;
  const swapchain = graph.import_resource(
    "swapchain",
    { kind: "imported", label: "swapchain" },
    bind("swapchain", (bindings) => bindings.swapchain)
  );
  let reflectionDebugColor: ResourceId | null = null;
  if (isSssrDebug(request.debugView)) {
    let output = -1;
    const debug = graph.withStage("debug-view", "SSSR", () =>
      graph.add(
        "SSSR/selected lobe debug",
        bind("sssr-debug-frame", (bindings) => ({ bindings })),
        (data, resources, context) =>
          owners.sssrDebug.encode(
            context.encoder as GPUCommandContext,
            resources.get(output),
            request.kind === "scene" ? request.debugView! : "",
            data.bindings.reflectionDebugLobe,
            reflectionsActive ? data.bindings.reflections : null,
            reflectionDiagnostic < 0 ? undefined : (resources.get(reflectionDiagnostic) as GPUBuffer)
          )
      )
    );
    debug.read(reflectedHdr);
    debug.read(gpuPreviousExposure);
    if (reflectionState >= 0) debug.read(reflectionState);
    if (reflectionDiagnostic >= 0) debug.read(reflectionDiagnostic);
    if (reflectionCapture >= 0) debug.read(reflectionCapture);
    output = debug.create("SSSR/debug color", {
      kind: "transient_texture",
      width: request.outputWidth,
      height: request.outputHeight,
      format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    reflectionDebugColor = output;
  }
  const debugColor =
    (aoTemporalPreview ? reconstructedRadiance : null) ??
    reflectionDebugColor ??
    (request.debugView !== undefined && request.debugView !== RenderDebugViewValue.None
      ? graph.withStage("debug-view", "debug", () =>
          owners.debug.addToGraph(
            graph,
            request.debugView!,
            {
              visibilityKey: result.frame.visibilityKey,
              nativeSurface: nativeHdr,
              packedVisibility: result.debugResolve,
              depth: sceneDepth,
              ambientOcclusion: null,
              aoConsumer: "off",
              velocity: seed,
              identity,
              seedView,
              instanceRevs,
              sourceInstances: instances,
              gPbr: null,
              gNormal: null,
              gAlbedo: null,
              gEmissive: null,
              surfaceFlags: null,
              temporalMask: temporalMask,
              indirectDiffuse: null,
              indirectSpecular: null,
              linearHdr: reconstructedRadiance
            } satisfies RenderDebugViewResources,
            request.outputWidth,
            request.outputHeight
          )
        )
      : null);
  const fullDebugPresent = debugColor !== null && !isNativeSurfaceOverlay(request.debugView);
  const allowPresentRcas = !fullDebugPresent && temporalPolicy !== "bypass" && !aoTemporalPreview;
  graph.withStage("present", "present", () =>
    owners.present.addToGraph(
      graph,
      fullDebugPresent ? debugColor! : reconstructedRadiance,
      swapchain,
      radiometry.adaptedExposure,
      gpuPreviousExposure,
      request.outputWidth,
      request.outputHeight,
      fullDebugPresent,
      initial.displayToneMapping ?? "engine",
      isNativeSurfaceOverlay(request.debugView) ? (debugColor ?? undefined) : undefined,
      {
        bloomGlow: fullDebugPresent ? null : bloomGlow,
        localExposureGrid: fullDebugPresent ? null : localExposureGrid,
        bindDynamic: bind("present-post", (bindings) => {
          const post = bindings.postProcess;
          const t2Passthrough = captureAmortizationOff("t2.taa-passthrough");
          const revertEdgeRcas = captureAmortizationOff("revert.m6-edge-rcas");
          // M6 §2.5: Upscaling RCAS moved to Post-R5 / Pre-DoF dual-gated pass (`Scope 398`), so Present RCAS
          // is strictly off in production at <1.0x and off at 1:1 default (`rcasAtNative: false`).
          // Arming `revert.m6-edge-rcas` disables Pre-DoF dual-gated RCAS and restores legacy Present RCAS.
          const rcasEnabled =
            !t2Passthrough &&
            allowPresentRcas &&
            ((isUpscaling && revertEdgeRcas) || (!isUpscaling && post?.filmFinish.rcasAtNative === true));
          return {
            bloomSettings: post?.bloom,
            filmFinish: post?.filmFinish,
            colorGrading: post?.colorGrading,
            toneMapping: post?.colorGrading.toneMapping ?? bindings.displayToneMapping ?? "engine",
            rcasSharpness: rcasEnabled ? (post?.filmFinish.rcasSharpness ?? 0.55) : null,
            frameIndex: bindings.postProcessFrameIndex ?? 0,
            captureFrameIndex: bindings.presentCaptureFrameIndex ?? bindings.frameIndex,
            localExposure: post?.localExposure,
            localExposureLogMin: LOCAL_EXPOSURE_LOG_MIN,
            localExposureLogSpan: LOCAL_EXPOSURE_LOG_SPAN
          };
        })
      }
    )
  );
  return graph.compile();
}

/** Visibility and HZB own the first semantic edges, including optional late recheck. */
function lowerVisibility(
  plan: FrameProgram,
  graph: FrameGraph,
  bind: SceneBind,
  owners: FrameProgramOwners,
  temporal: {
    readonly instanceId: ResourceId;
    readonly instanceRevs: ResourceId;
    readonly dynamicVelocity: ResourceId;
    readonly temporalView: ResourceId;
  },
  scheme2b?: {
    readonly makeScheme2BContext: (
      currentDeferredGbuf: ResourceId | undefined,
      currentVtFeedback: ResourceId | undefined,
      weatherIds?: { surfaceWeatherUniform?: ResourceId; precipitationOcclusionPacked?: ResourceId }
    ) => PackedVisibilityScheme2BContext | undefined;
    readonly deferredGbuf?: ResourceId;
    readonly vtFeedback?: ResourceId;
    readonly addPrecipitationOcclusion?: (
      frameInstances: ResourceId,
      cameraBuffer: ResourceId
    ) => { surfaceWeatherUniform?: ResourceId; precipitationOcclusionPacked?: ResourceId };
  }
): {
  result: PackedVisibilityOutputs;
  cameraBuffer: ResourceId;
  builtHzb: ResourceId | undefined;
  windField: ResourceId;
} {
  if (plan.request.kind !== "scene") throw new Error("Visibility requires a scene Frame Program");
  const depth = graph.import_resource(
    "depth",
    { kind: "imported", label: "depth32float" },
    bind("depth", (bindings) => bindings.depth)
  );
  const cameraBuffer = graph.import_resource(
    "camera",
    { kind: "imported", label: "current camera" },
    bind("camera", (bindings) => bindings.view.gpu_camera_state.buffer)
  );
  const windImported = graph.import_resource(
    "foliage-wind-field",
    { kind: "imported", label: "Foliage dual-frame wind field" },
    bind("foliage-wind-field", (bindings) => bindings.view.globalWind.bindings.texture)
  );
  const hasGroundCover = plan.request.hasGroundCover === true;
  const windPass = graph.withStage("visibility", "GlobalWindField", () =>
    graph.add(
      "Foliage/global wind field update",
      bind("foliage-wind-job", (bindings) => ({
        view: bindings.view,
        hasConsumers:
          hasGroundCover ||
          bindings.vsmWpo?.enabled === true ||
          bindings.runtime.nativeMaterials?.hasWindAnimated === true
      })),
      (data, _resources, context) => {
        if (!data.hasConsumers) {
          return;
        }
        data.view.globalWind.encode(
          context.encoder as GPUCommandContext,
          data.view.environment.scene.wind.snapshot()
        );
      }
    )
  );
  const windField = windPass.write(windImported);
  windPass.make_side_effect();
  const counters = graph.import_resource(
    "visibility-counters",
    { kind: "imported", label: "counter sink" },
    bind(
      "counter-sink",
      (bindings) => bindings.job.prepared.bindings?.counters ?? bindings.runtime.counterSink
    )
  );
  const work = graph.import_resource(
    "meshlet-work",
    { kind: "imported", label: "GPU MeshletWork" },
    bind("meshlet-work", (bindings) => {
      return bindings.job.prepared.execution.refs;
    })
  );
  const previousHzb =
    plan.request.previousHzb || plan.request.currentHzbLateRecheck
      ? graph.import_resource(
          "previous-hzb",
          { kind: "imported", label: "previous HZB" },
          bind("previous-hzb", (bindings) => bindings.hzb.getPreviousTexture())
        )
      : undefined;
  const frameInstances = graph.import_resource(
    "frame-instances",
    { kind: "imported", label: "GPU-selected frame instance transforms" },
    bind("frame-instances", (bindings) => bindings.job.prepared.execution.instances)
  );
  const frameGeometry = graph.import_resource(
    "frame-geometry",
    { kind: "imported", label: "GPU-selected shared frame geometry" },
    bind("frame-geometry", (bindings) => bindings.job.prepared.execution.resident)
  );
  const visJob = bind("visibility-job", (bindings) => bindings.job);
  let weatherIds: { surfaceWeatherUniform?: ResourceId; precipitationOcclusionPacked?: ResourceId } | undefined;
  let result: PackedVisibilityOutputs;
  if (scheme2b?.addPrecipitationOcclusion !== undefined) {
    const beginScheme2B = scheme2b.makeScheme2BContext(scheme2b.deferredGbuf, scheme2b.vtFeedback);
    const begun = graph.withStage("visibility", "visibility", () =>
      owners.visibility.addBeginToGraph(graph, visJob, {
        camera: cameraBuffer,
        counters,
        meshletWorkRecords: work,
        frameInstances,
        frameGeometry,
        previousHzb,
        windField,
        depth,
        instanceId: temporal.instanceId,
        instanceRevs: temporal.instanceRevs,
        dynamicVelocity: temporal.dynamicVelocity,
        temporalView: temporal.temporalView,
        scheme2b: beginScheme2B
      })
    );
    weatherIds = scheme2b.addPrecipitationOcclusion(begun.frameInstances, cameraBuffer);
    const mainScheme2B = scheme2b.makeScheme2BContext(
      scheme2b.deferredGbuf,
      scheme2b.vtFeedback,
      weatherIds
    );
    result = graph.withStage("visibility", "visibility", () =>
      owners.visibility.addMainDrawToGraph(graph, visJob, begun, {
        camera: cameraBuffer,
        counters,
        meshletWorkRecords: begun.meshletWorkRecords,
        frameInstances: begun.frameInstances,
        frameGeometry,
        previousHzb,
        windField,
        depth,
        instanceId: temporal.instanceId,
        instanceRevs: begun.instanceRevs,
        dynamicVelocity: temporal.dynamicVelocity,
        temporalView: temporal.temporalView,
        scheme2b: mainScheme2B
      })
    );
  } else {
    const mainScheme2B = scheme2b?.makeScheme2BContext(scheme2b.deferredGbuf, scheme2b.vtFeedback);
    result = graph.withStage("visibility", "visibility", () =>
      owners.visibility.addToGraph(graph, visJob, {
        camera: cameraBuffer,
        counters,
        meshletWorkRecords: work,
        frameInstances,
        frameGeometry,
        previousHzb,
        windField,
        depth,
        instanceId: temporal.instanceId,
        instanceRevs: temporal.instanceRevs,
        dynamicVelocity: temporal.dynamicVelocity,
        temporalView: temporal.temporalView,
        scheme2b: mainScheme2B
      })
    );
  }
  const hzbCurrent = plan.stages.includes("hzb")
    ? graph.import_resource(
        "current-hzb",
        { kind: "imported", label: "current HZB" },
        bind("current-hzb", (bindings) => bindings.hzb.getCurrentTexture())
      )
    : undefined;
  const hzbBuilder =
    hzbCurrent === undefined
      ? undefined
      : graph.withStage("hzb", "HZB", () =>
          graph.add(
            "Visibility/build HZB",
            bind("hzb-build", (bindings) => ({ hzb: bindings.hzb, depth: bindings.depth })),
            (data, _resources, context) => {
              data.hzb.build((context.encoder as GPUCommandContext).gpu_encoder, data.depth);
            }
          )
        );
  hzbBuilder?.read(result.frame.depth);
  let builtHzb = hzbBuilder?.write(hzbCurrent!);
  if (plan.request.currentHzbLateRecheck) {
    if (builtHzb === undefined) throw new Error("Late visibility recheck requires current HZB");
    const recoveryScheme2B = scheme2b?.makeScheme2BContext(
      result.deferredGbuf ?? scheme2b.deferredGbuf,
      result.vtFeedback ?? scheme2b.vtFeedback,
      weatherIds
    );
    result = graph.withStage("visibility", "visibility", () =>
      owners.visibility.addCurrentHzbLateRecheckToGraph(
        graph,
        bind("late-visibility-job", (bindings) => bindings.job),
        {
          camera: cameraBuffer,
          counters: result.counters,
          currentHzb: builtHzb!,
          sourceMeshletWork: result.frame.meshletWork.records,
          visibilityKey: result.frame.visibilityKey,
          depth: result.frame.depth,
          temporalView: temporal.temporalView,
          sourceFrame: result.frame,
          vtFeedbackIds: result.vtFeedbackIds,
          vtFeedbackDepth: result.vtFeedbackDepth,
          scheme2b: recoveryScheme2B
        }
      )
    );
    const finalHzb = graph.withStage("hzb", "HZB", () =>
      graph.add(
        "Visibility/final HZB",
        bind("hzb-final", (bindings) => ({
          hzb: bindings.hzb,
          depth: bindings.depth,
          execution: bindings.job.prepared.execution
        })),
        (data, _resources, context) => {
          if (data.execution.skipRecoveryThisFrame) {
            return;
          }
          data.hzb.build(
            (context.encoder as GPUCommandContext).gpu_encoder,
            data.depth,
            undefined,
            data.execution.refs
          );
        }
      )
    );
    finalHzb.read(result.frame.depth);
    builtHzb = finalHzb.write(builtHzb);
    finalHzb.make_side_effect();
  }
  return { result, cameraBuffer, builtHzb, windField };
}

/** Step two installs the final HDR/Temporal/Presentation chain after Appearance data consumers are complete. */
