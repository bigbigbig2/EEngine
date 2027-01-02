import type { NativeTransparency } from "../surface/NativeTransparency.js";
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { abortCaptureTaps, commitCaptureTaps, recordCaptureTap } from "../../devtools/CaptureTaps.js";
import type { OctahedralImpostorPass } from "../foliage/OctahedralImpostorPass.js";
import type { GroundCoverPass } from "../foliage/GroundCoverPass.js";
import type { SunShadowPass } from "../lighting/SunShadowPass.js";
import {
  NATIVE_SHARED_SHADOW_PARAMS_BINDING,
  NATIVE_SHARED_SHADOW_VOLUME_BINDING
} from "../../shaders/lighting/shared_shadow_volume.js";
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
import { ATMOSPHERE_SUN_ANGULAR_RADIUS, PHYSICAL_LIGHTING_DIAGNOSTICS, physicalGroundSunIrradiance } from "../environment/PhysicalEnvironmentState.js";
import { lightingTermsCaptureArmed } from "../../devtools/LightingTermsCapture.js";
import { AO_PROFILES } from "../ao/AmbientOcclusionSettings.js";
import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import { nativeWinnerGeometry } from "../ResidentWinnerGeometry.js";
import { transparentDemandContext } from "../ViewGeometryExecution.js";
import { nativeSurfacePhysicalSunEntries } from "../../shaders/native/native_surface_lighting.js";
import { FrameGraph, FrameGraphBindingLayout, type CompiledFrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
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
import type { SceneFrameBindings } from "./SceneFrameBindings.js";
import { frameHasOit, frameHasSeparateTranslucency, frameTemporalPolicy, frameUsesDeferredGBuffer,
  frameUsesInlineTemporalClassification, type SceneFrameShape } from "./SceneFrameShape.js";
import { counterByteOffset } from "../../debug/GpuFrameCounters.js";

// The actual sky-disc source size is shared by primary visibility and the
// current world incident product. Do not infer a second angular radius.
function sceneSunTanAngularRadius(frame: SceneFrameBindings): number {
  return Math.tan(frame.environmentSnapshot?.sunAngularRadius??ATMOSPHERE_SUN_ANGULAR_RADIUS);
}
export type SceneFrameGraphOwners = Readonly<{
  diagnosticLayoutKey?: string;
  visibilityCounter?: VisibilityCounterPass;
  visibilityDiagnostics?: boolean;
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
}>;

type SceneBind = <T extends object>(name: string, resolve: (bindings: SceneFrameBindings) => T) => T;

/** Compile directly from the actual frame shape and late-bound owners/resources.
 * FrameGraph is the only dependency graph; no logical product graph is lowered. */
export function compileSceneFrameGraph(
  plan: SceneFrameShape,
  initial: SceneFrameBindings,
  owners: SceneFrameGraphOwners
): CompiledFrameGraph {
  const request = plan.request;
  const temporalFilterEnabled = frameTemporalPolicy(request) !== "bypass";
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
  const needsFrameLobes = (_frame: SceneFrameBindings, hasCoat: boolean, hasIndependent = false): boolean =>
    hasIndependent || (hasCoat && request.aoProfile !== "off");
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
        bind("physical-environment-sun", (bindings) => bindings.transport.environment!.parameters)
      );
  let deferredSurfaceProduct: ResourceId | undefined = usesDeferred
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
            const skipVis =
              usesDeferred &&
              !material.publication.hasNonMrtOpaque &&
              !frame.job.prepared.execution.allowSwThisFrame;
            const acquired = owners.surface.acquireDeferredMrt(
              request.internalWidth,
              request.internalHeight,
              hasExt,
              frame.frameIndex,
              hasSlab2,
              needsFrameLobes(frame, material.hasDeferredCoat, material.hasDeferredIndependent),
              { hasEon: material.hasDeferredEon, hasSlab1: material.hasDeferredSlab1,hasF90Tail:material.hasDeferredF90Tail,hasConstExtMrt:material.publication.hasConstExtMrt,needsMrtStorage:!skipVis,needsReflectionLobesClear:material.hasDeferredIndependent }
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
                  : (frame.transport.environment?.parameters ?? null),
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
      deferredGbuf: deferredSurfaceProduct,
      vtFeedback,
      addPrecipitationOcclusion
    }
  );
  if (result.deferredGbuf !== undefined) {
    deferredSurfaceProduct = result.deferredGbuf;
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
    const skipVisBufferShading =
      scheme2bActive &&
      usesDeferred &&
      !nativeMaterials.publication.hasNonMrtOpaque &&
      !frame.job.prepared.execution.allowSwThisFrame;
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
      microAttrChunkCapacity,
      skipEncode: skipVisBufferShading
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
  const frameInstancesAfterShadow = result.frame.frameInstances;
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
  const lightingFrame = initial.transport.finalPixelLighting;
  let finalLighting: ResourceId | undefined =
    lightingFrame === null
      ? undefined
      : graph.import_resource(
          "Final Pixel/lighting directory",
          { kind: "imported" },
          bind("final-lighting-directory", (bindings) => bindings.transport.finalPixelLighting!.buffer)
        );
  const lightingRanges =
    lightingFrame === null
      ? undefined
      : graph.import_resource(
          "Final Pixel/lighting ranges",
          { kind: "imported" },
          bind("final-lighting-ranges", (bindings) => bindings.transport.finalPixelLighting!.ranges)
        );
  let vsmAtlasDepth: ResourceId | null = null;
  let vsmSamplingConstants: ResourceId | null = null;
    const needsDirectLight = plan.directLighting;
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
  if (initial.unifiedShadows !== null) {
    vsmAtlasDepth = graph.import_resource(
      "UnifiedShadow/4096x4096 depth atlas",
      { kind: "imported", label: "Unified shadow atlas depth" },
      bind("unified-shadow-atlas-depth", (bindings) => bindings.unifiedShadows!.atlasDepth)
    );
    vsmSamplingConstants = graph.import_resource(
      "UnifiedShadow/sun CSM constants",
      { kind: "imported", label: "Unified sun CSM constants" },
      bind("unified-shadow-sun-constants", (bindings) => bindings.unifiedShadows!.sunConstantsBuffer)
    );
    if (plan.shadowDemand) {
      const sunCsmNode = graph.withStage("vsm", "sunCsm", () =>
        graph.add(
          "UnifiedShadow/SunCSM",
          bind("unified-shadow-sun-frame", (bindings) => ({ bindings })),
          (data, _resources, context) => {
            const f = data.bindings;
            if (!f.unifiedShadows || !f.unifiedShadowSun) {
              return;
            }
            const camPos: readonly [number, number, number] = [
              f.camera.worldMatrix[12]!,
              f.camera.worldMatrix[13]!,
              f.camera.worldMatrix[14]!
            ];
            f.unifiedShadows.encodeSun(context.encoder as GPUCommandContext, {
              active: f.unifiedShadowSun.active,
              sunDirectionToLight: f.unifiedShadowSun.sunDirectionToLight,
              tanSunAngularRadius: f.unifiedShadowSun.tanSunAngularRadius,
              cameraPosition: camPos,
              frameIndex: f.aoSampleIndex,
              staticSceneVersion: f.unifiedShadowSun.staticSceneVersion,
              streamingContentRevision: f.unifiedShadowSun.streamingContentRevision,
              hasMovingInstances: f.hasMovingInstances === true,
              movingCasterBounds: f.movingCasterBounds ?? null,
              windTicked: f.unifiedShadowSun.windTicked,
              forceRefresh: f.unifiedShadowSun.forceRefresh,
              runtime: f.runtime,
              scene: f.job.scene,
              mainExecution: f.job.prepared.execution,
              cameraBuffer: f.view.gpu_camera_state.buffer,
              demandFrameIndex: f.job.demandFrameIndex ?? f.frameIndex,
              sseThreshold: f.job.sseThreshold
            });
          }
        )
      );
      sunCsmNode.read(frameInstancesAfterShadow);
      sunCsmNode.read(cameraBuffer);
      sunCsmNode.read(windField);
      vsmAtlasDepth = sunCsmNode.write(vsmAtlasDepth);
      vsmSamplingConstants = sunCsmNode.write(vsmSamplingConstants);
    }
    if (request.localShadows) {
      const localAtlasNode = graph.withStage("vsm", "localShadowAtlas", () =>
        graph.add(
          "UnifiedShadow/LocalAtlas",
          bind("unified-shadow-local-frame", (bindings) => ({ bindings })),
          (data, _resources, context) => {
            const f = data.bindings;
            if (!f.unifiedShadows || !f.localVsm?.active || !f.localVsmCamera) {
              return;
            }
            f.unifiedShadows.encodeLocal(context.encoder as GPUCommandContext, {
              plan: f.localVsm,
              cameraPosition: f.localVsmCamera.position,
              width: result.frame.domain.width,
              height: result.frame.domain.height,
              tanHalfFovY: f.localVsmCamera.tanHalfFovY,
              staticSceneVersion: f.localVsm.staticSceneVersion,
              streamingContentRevision: f.job.streamingRuntime?.contentRevision ?? 0,
              hasMovingInstances: f.hasMovingInstances === true,
              movingCasterBounds: f.movingCasterBounds ?? null,
              windTicked: f.unifiedShadowSun?.windTicked === true,
              forceRefresh: f.unifiedShadowSun?.forceRefresh === true,
              runtime: f.runtime,
              scene: f.job.scene,
              mainExecution: f.job.prepared.execution,
              cameraBuffer: f.view.gpu_camera_state.buffer,
              demandFrameIndex: f.job.demandFrameIndex ?? f.frameIndex,
              sseThreshold: f.job.sseThreshold,
              lightingDirectory: f.transport.finalPixelLighting
                ? { buffer: f.transport.finalPixelLighting.buffer, plan: f.transport.finalPixelLighting.plan }
                : undefined
            });
          }
        )
      );
      localAtlasNode.read(frameInstancesAfterShadow);
      localAtlasNode.read(cameraBuffer);
      localAtlasNode.read(windField);
      vsmAtlasDepth = localAtlasNode.write(vsmAtlasDepth);
      if (finalLighting !== undefined) {
        finalLighting = localAtlasNode.write(finalLighting);
      }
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
        bind("light-records", (bindings) => bindings.transport.world.lights.buffer_data)
      )
    : undefined;
  const atmosphereEnvironment = !request.physicalEnvironment
    ? undefined
    : graph.import_resource(
        "physical-environment-transmittance",
        { kind: "imported", label: "Physical Environment transmittance" },
        bind(
          "physical-environment-transmittance",
          (bindings) => bindings.transport.environment!.luts.views.transmittance
        )
      );
  const opticalSkyView = request.physicalEnvironment
    ? graph.import_resource(
        "environment-sky-view",
        { kind: "imported" },
        bind(
          "environment-sky-view",
          (bindings) =>
            bindings.transport.environment!.atmosphereView?.skyView ?? bindings.transport.environment!.luts.views.worldSkyView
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
        bind("environment-aerial", (bindings) => bindings.transport.environment!.atmosphereView!.aerialPerspective)
      );
    }
    return opticalAerialId;
  };
  const opticalSkyIrradiance =
    request.physicalEnvironment &&
    (request.fog || frameHasOit(request) || frameHasSeparateTranslucency(request))
      ? graph.import_resource(
          "environment-sky-irradiance",
          { kind: "imported" },
          bind("environment-sky-irradiance", (bindings) => bindings.transport.environment!.luts.views.irradiance)
        )
      : undefined;
  const localTransparentFrame = bind("transparent-local-frame", (bindings) => ({ bindings }));
  const clusters =
    lightRecords === undefined
      ? undefined
      : graph.withStage("local-light-work", "localLightWork", () =>
          owners.localLightWork.addToGraph(
            graph,
            bind("local-light-work-job", (bindings) => ({ frame: bindings.transport.localLightWork! })),
            {
              parameters: bind("local-light-parameters", (bindings) => bindings.transport.localLightWork!.parameters),
              lookup: bind("local-light-lookup", (bindings) => bindings.transport.localLightWork!.lookup),
              data: bind("local-light-data", (bindings) => bindings.transport.localLightWork!.data)
            },
            {
              depth: result.frame.depth,
              database: lightRecords,
              lookup: finalLighting,
              media:
                request.localMediaLightWork && fogParamsResource !== undefined && fogVolumesResource !== undefined
                  ? { parameters: fogParamsResource, volumes: fogVolumesResource }
                  : undefined,
              transparent: request.localTransparentLightWork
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
  const resolveInlineQuery = (f: SceneFrameBindings) => f.transport.world.query?.inlineQuery ?? null;
  const resolveCoverageMaterials = (f: SceneFrameBindings) => f.transport.world.query?.coverageMaterials ?? null;

  // One real camera sun-visibility volume consumed by the participating
  // medium. Its actual current texture is only read after successful encode.
  let sharedShadowVolumePass:import("../../framegraph/FrameGraph.js").PassBuilder|undefined;
  if(request.sharedShadowVolume) {
    const shvNode = graph.add(
      "SharedShadowVolume/froxel",
      bind("shared-shadow-volume-frame", (bindings) => ({ bindings })),
      (data, resources, context) => {
        const f = data.bindings;
        const shvOwner = f.sharedShadowVolumeOwner;
        if (!shvOwner || !f.transport.environment) throw new Error("Requested volume shadow has no producer");
        const pe = f.view.environment.scene.physical_environment;
        const shadowQuery=resolveInlineQuery(f);
        if(!shadowQuery)throw new Error("Requested volume shadow has no current geometry query");
        const command = context.encoder as GPUCommandContext;
        const sunDir = pe.sunDirectionWorld;
        const camWorld: readonly [number, number, number] = [
          f.camera.worldMatrix[12]!,
          f.camera.worldMatrix[13]!,
          f.camera.worldMatrix[14]!
        ];
        const nearDist = f.fog?.froxelNear ?? Math.max(0.25, f.camera.near);
        const farDist = f.fog?.froxelMaxDistance ?? Math.min(300.0, f.camera.far);
        if(!shvOwner.encode({
          command,
          inverseViewProjection: f.view.gpu_camera_state.view_projection_matrix_inverse,
          currViewProjection: f.view.gpu_camera_state.viewProjectionMatrix,
          cameraPosition: camWorld,
          sunDirectionToLight: [sunDir[0]!, sunDir[1]!, sunDir[2]!],
          nearDistance: nearDist,
          farDistance: farDist,
          frameIndex: f.aoSampleIndex,
          resetHistory: f.temporalReset === true,
          vsm:
            vsmAtlasDepth !== null && vsmSamplingConstants !== null && f.transport.finalPixelLighting !== null
              ? {
                  constants: resources.get(vsmSamplingConstants) as GPUBuffer,
                  descriptors: {
                    buffer: resources.get(finalLighting!) as GPUBuffer,
                    offset: f.transport.finalPixelLighting.plan.descriptorOffset,
                    size: f.transport.finalPixelLighting.plan.descriptorBytes
                  },
                  atlas: resolveTextureView(resources.get(vsmAtlasDepth)),
                  sampler: owners.surface.neutralLightingEntries.find((e) => e.binding === 16)!
                    .resource as GPUSampler
                }
              : null,
          clouds: f.transport.environment.clouds
            ? {
                parameters: f.transport.environment.clouds.parameters,
                bsm: f.transport.environment.clouds.bsm
              }
            : null,
          shadowQuery
        }))throw new Error("Current volume shadow producer is pending");
        if(!shvOwner.currentResult(command))throw new Error("Current volume shadow result missing");
      }
    );
    shvNode.read(cameraBuffer);
    if (finalLighting !== undefined) shvNode.read(finalLighting);
    if (vsmAtlasDepth !== null) shvNode.read(vsmAtlasDepth);
    if (vsmSamplingConstants !== null) shvNode.read(vsmSamplingConstants);
    if (cloudProducts?.parameters !== undefined) shvNode.read(cloudProducts.parameters);
    sharedShadowVolumePass=shvNode;
  }

  if (request.clouds) {
    cloudProducts={
      luminance:graph.import_resource("Cloud/current L",{kind:"imported"},bind("cloud-current-l",b=>b.clouds!.output[0])),
      transmission:graph.import_resource("Cloud/current T",{kind:"imported"},bind("cloud-current-t",b=>b.clouds!.output[1])),
      parameters:graph.import_resource("Cloud/view parameters",{kind:"imported"},bind("cloud-view-params",b=>b.cloudResources!.parameters))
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
          f.transport.environment!.clouds!,
          resources.get(cameraBuffer) as GPUBuffer,
          f.transport.environment!.parameters,
          depth.gpu_texture ?? depth,
          f.transport.environment!.luts.views.transmittance,
          f.transport.environment!.atmosphereView!.aerialPerspective,
          f.transport.environment!.luts.sampler,
          f.transport.environment!.clouds!.sampledTime,
          `${f.transport.environment!.clouds!.revision}`,
          f.historyReset,
          hzbRes ? (hzbRes.gpu_texture ?? hzbRes) : null
        );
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
  const surfaceEnvironment = !request.hasLit
    ? undefined
    : request.environmentSource === "authored"
      ? {
          diffuse: graph.import_resource(
            "Lighting/authored diffuse irradiance",
            { kind: "imported" },
            bind(
              "lighting-authored-diffuse",
              (bindings) => bindings.transport.world.lights.authoredIbl.views.diffuse
            )
          ),
          specular: graph.import_resource(
            "Lighting/authored filtered specular",
            { kind: "imported" },
            bind(
              "lighting-authored-specular",
              (bindings) => bindings.transport.world.lights.authoredIbl.views.specular
            )
          ),
          dfg: graph.import_resource(
            "Lighting/authored DFG",
            { kind: "imported" },
            bind(
              "lighting-authored-dfg",
              (bindings) => bindings.transport.world.lights.authoredIbl.views.dfg
            )
          )
        }
      : request.environmentSource !== "physical"
        ? undefined
        : {
            diffuse: graph.import_resource(
              "Lighting/sky diffuse irradiance",
              { kind: "imported" },
              bind("lighting-sky-diffuse", (bindings) => bindings.transport.environment!.ibl!.views.diffuse)
            ),
            specular: graph.import_resource(
              "Lighting/sky filtered specular",
              { kind: "imported" },
              bind("lighting-sky-specular", (bindings) => bindings.transport.environment!.ibl!.views.specular)
            ),
            dfg: graph.import_resource(
              "Lighting/DFG",
              { kind: "imported" },
              bind("lighting-dfg", (bindings) => bindings.transport.environment!.ibl!.views.dfg)
            )
          };
  if (request.hasLit && (lightRecords === undefined || clusters === undefined)) {
    throw new Error("Native Surface requires LocalLightWork providers");
  }
  let nativeHdr = -1;
  let groundCoverVis: ResourceId | undefined;
  let groundCoverDepth: ResourceId | undefined;
  let sunShadowMask: ResourceId | undefined;
  const nativeLightingEntries = (
    frame: SceneFrameBindings,
    resources: { get(id: ResourceId): unknown },
    options?: { readonly includeAo?: boolean }
  ): GPUBindGroupEntry[] => {
    const entries: GPUBindGroupEntry[] = [];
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
                    ? frame.transport.world.lights.authoredIbl.sampler
                    : frame.transport.environment!.ibl!.sampler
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
      if (frame.transport.environment !== null) {
        entries.push(
          { binding: 14, resource: frame.transport.environment.luts.views.transmittance },
          { binding: 20, resource: owners.surface.solarSampler },
          ...nativeSurfacePhysicalSunEntries({
            parameters: frame.transport.environment.parameters
          })
        );
        if (request.clouds) entries.push(...cloudEntries(frame.transport.environment.clouds!, 21, true));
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
    const entries = includeLateLighting
      ? nativeLightingEntries(frame,resources,{includeAo:true})
      : frame.transport.environment ? nativeSurfacePhysicalSunEntries({parameters:frame.transport.environment.parameters}) : [];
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
            giActive: false,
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
        frame.transport.world.lights.activeLocalLightIds.length > 0 ||
        frame.transport.world.lights.hasDirectionalLights,
      hasActiveLocalShadows: Boolean(frame.localVsm?.active),
      hasDeferredExtended: material.hasDeferredExtended,
      hasDeferredEon: material.hasDeferredEon,
      hasDeferredSlab1: material.hasDeferredSlab1,
      hasDeferredF90Tail:material.hasDeferredF90Tail,

      publishReflectionLobes: needsFrameLobes(frame, material.hasDeferredCoat, material.hasDeferredIndependent),
      hasDeferredSlab2: material.hasDeferredSlab2,
      hasDeferredThinFilm: material.hasDeferredThinFilm,
      hasDeferredCoat: material.hasDeferredCoat,
      hasDeferredTranslucency: material.hasDeferredTranslucency,
      hasDeferredIndependent: material.hasDeferredIndependent,
      microDispatch: scheme2bEnabledFor(frame)
        ? {
            buffer: frame.job.prepared.execution.microDispatchArgs,
            tilesOffset: VIEW_GEOMETRY_DISPATCH_OFFSETS.microTiles,
            denseOffset: VIEW_GEOMETRY_DISPATCH_OFFSETS.microDense
          }
        : undefined,
      skipVisBufferShading:
        scheme2bEnabledFor(frame) &&
        usesDeferred &&
        !material.publication.hasNonMrtOpaque &&
        !frame.job.prepared.execution.allowSwThisFrame
    };
    owners.surface.prepareFrameNow(surfaceFrame);
    return surfaceFrame;
  };

  const temporalPolicy = frameTemporalPolicy(request);
  const inlineTemporalClassify = frameUsesInlineTemporalClassification(request);
  const temporalDebug =
    request.debugView === RenderDebugViewValue.Velocity ||
    request.debugView === RenderDebugViewValue.TemporalDisocclusion ||
    request.debugView === RenderDebugViewValue.HistoryValidity ||
    request.debugView === RenderDebugViewValue.Reactive;
  // Color resolve, SunShadow, Reflections, MIP de-occlusion, and demanded debug share one exact history import.
  const previousIdentity =
    temporalPolicy !== "bypass" || temporalDebug || request.hasSunShadow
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

  // M6 §2.3: pre-GBuffer de-occlusion MIP safety factor `d_safe` is only needed when upscaling
  // (`internalWidth < outputWidth`) applies aggressive negative MIP bias `log2(s)`; at 1:1 native
  // `baseBias == 0`, NativeSurface binds the neutral 1x1 safety view with zero extra pass/VRAM.
  let mipSafetyId: ResourceId | undefined;
  if (
    usesDeferred &&
    temporalPolicy !== "bypass" &&
    request.internalWidth < request.outputWidth &&
    previousDepthId !== undefined &&
    previousIdentity !== undefined
  ) {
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
      physicalEnvironmentSun,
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
    if (deferredSurfaceProduct !== undefined) {
      gbufferNode.read(deferredSurfaceProduct);
    }
    reactive = gbufferNode.write(reactive);
    deferredSurfaceProduct = gbufferNode.write(deferredSurfaceProduct!);
  }

  // Half-res 32-bit Visibility Bitmask AO + Bitmask-GGX consumes builtHzb and upsamples inside Pass 2B.
  if (request.aoProfile !== "off" && builtHzb === undefined) {
    throw new Error("Inline 32-bit VBAO requires the shared UnifiedDepthPyramid (hzb)");
  }

  if (request.fog && request.physicalEnvironment && fogParamsResource !== undefined && fogIntegratedResource !== undefined) {
    const fogNode = graph.add(
      "Fog/Froxel volumetric integration",
      bind("fog-frame", (bindings) => ({ bindings })),
      (data, resources, context) => {
        const f = data.bindings;
        if (!f.fog || !f.fogOwner || !f.transport.environment) {
          return;
        }
        const command = context.encoder as GPUCommandContext;
        const hzbRes =
          builtHzb !== undefined
            ? (resources.get(builtHzb) as GPUTexture & { gpu_texture?: GPUTexture })
            : null;
        const currentShadow=request.sharedShadowVolume?f.sharedShadowVolumeOwner?.currentResult(context.encoder as GPUCommandContext)??null:null;
        const shvView=currentShadow?.view??null;
        const shvParams=currentShadow?.params??null;
        let encodeShadowCwbvhGroup: ((layout: GPUBindGroupLayout) => GPUBindGroup | null) | undefined;
        let fogAlphaResolve:
          | {
              readonly shadowQuery: NonNullable<ReturnType<typeof resolveInlineQuery>>;
              readonly coverageMaterials: ReturnType<typeof resolveCoverageMaterials>;
              readonly hasMaskedMaterials: boolean;
              readonly shadowOptics?: GPUBuffer;
            }
          | undefined;
        {
          const shadowQuery = resolveInlineQuery(f);
          if (shadowQuery !== null) {
            const optics = f.transport.world.query?.shadowOpticsBuffer ?? undefined;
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
        const mediumReady=f.fogOwner.encode(
          command,
          f.fog,
          f.transport.environment,
          f.transport.localLightWork,
          vsmAtlasDepth !== null && vsmSamplingConstants !== null
            ? {
                constants: resources.get(vsmSamplingConstants) as GPUBuffer,
                descriptors: {
                  buffer: resources.get(finalLighting!) as GPUBuffer,
                  offset: f.transport.finalPixelLighting!.plan.descriptorOffset,
                  size: f.transport.finalPixelLighting!.plan.descriptorBytes
                },
                atlas: resolveTextureView(resources.get(vsmAtlasDepth)),
                sampler: owners.surface.neutralLightingEntries.find((e) => e.binding === 16)!
                  .resource as GPUSampler
              }
            : undefined,
          hzbRes ? (hzbRes.gpu_texture ?? hzbRes) : null,
          shvView !== null && shvParams !== null ? { view: shvView, params: shvParams } : undefined,
          encodeShadowCwbvhGroup,
          fogAlphaResolve
        );
        if(f.fog.enabled&&f.fog.froxelEnabled&&mediumReady===null)throw new Error('Current camera-medium integration is not ready');
      }
    );
    if (vtFeedback !== undefined) {
      vtFeedback = fogNode.write(vtFeedback);
    }
    if(sharedShadowVolumePass)fogNode.dependsOn(sharedShadowVolumePass);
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
    const sunInputDepth = groundCoverDepth ?? result.frame.depth;
    const sunNode = graph.withStage("surface", "SunShadow", () =>
      graph.add("SunShadow/CSM-PCSS-Resolve", nativeFrame, (data, resources, context) => {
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
        let sunDir: [number, number, number] = [0.39036, 0.89225, 0.22306];
        if (frame.transport.environment !== null) {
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
        const csmActive =
          frame.unifiedShadows !== null &&
          frame.unifiedShadowSun?.active === true &&
          vsmSamplingConstants !== null &&
          vsmAtlasDepth !== null;
        const neutralConstants = owners.surface.neutralLightingEntries.find((e) => e.binding === 8)!.resource as { buffer: GPUBuffer };
        const neutralAtlas = owners.surface.neutralLightingEntries.find((e) => e.binding === 10)!.resource as GPUTextureView;
        const compareSampler =
          frame.unifiedShadows?.compareSampler ??
          (owners.surface.localVsmCompareSamplerEntry.resource as GPUSampler);
        const cs = scene.contactShadows;
        const contactEnabled = cs.enabled !== false;
        const contactThicknessM = cs.surfaceThickness > 0.004 ? cs.surfaceThickness : 0.035;
        sunOwner.encode(command, {
          width: request.internalWidth,
          height: request.internalHeight,
          settings: surfaceInputs.settings,
          sunConstantsBuffer: csmActive
            ? (resources.get(vsmSamplingConstants!) as GPUBuffer)
            : neutralConstants.buffer,
          shadowAtlasView: csmActive
            ? resolveTextureView(resources.get(vsmAtlasDepth!))
            : neutralAtlas,
          compareSampler,
          contactDepthTexture: texture(sunInputDepth),
          deferredRt2View: surfaceInputs.rt2View,
          outputTexture: texture(sunShadowMask!),
          csmActive,
          sunDirectionToLight: sunDir,
          tanSunAngularRadius: sceneSunTanAngularRadius(frame),
          frameIndex: frame.aoSampleIndex,
          contactEnabled,
          contactThicknessM
        });
      })
    );
    for (const id of [
      sunInputDepth,
      deferredSurfaceProduct,
      cameraBuffer,
      vsmSamplingConstants,
      vsmAtlasDepth,
      physicalEnvironmentSun
    ]) {
      if (id !== undefined && id !== null) {
        sunNode.read(id);
      }
    }
    sunShadowMask = sunNode.create("SunShadow/CSM-PCSS mask", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "rgba8unorm",
      domain: "internal-full",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
  }

  let incidentPass: ReturnType<FrameGraph["add"]> | undefined, opticalMap: ResourceId | undefined, glassMask: ResourceId | undefined, glassWinner: ResourceId | undefined;
  if (request.incidentTransport || request.glassOptical) {
    if (request.incidentTransport && (!usesDeferred || deferredSurfaceProduct === undefined)) {
      throw new Error("Incident transport requires the actual lit Native receiver product");
    }
    const incident = graph.add("Transport/actual world-source incident and optical demand", nativeFrame, (data, resources, context) => {
      const f = data.bindings;
      const world = f.transport.world;
      const owner = world.incident;
      const mrt = owners.surface.preparedDeferredMrt;
      if (!owner || !world.query || (request.incidentTransport && !mrt)) {
        throw new Error("Current directional incident source or receiver is missing");
      }
      const depth = resolveTextureView(resources.get(result.frame.depth));
      const visible = resolveTextureView(resources.get(result.frame.visibilityKey));
      const sun = f.view.environment.scene.physical_environment;
      const radius = sceneSunTanAngularRadius(f);
      owner.encode({
        command: context.encoder as GPUCommandContext,
        snapshot: world.query,
        lights: world.lights,
        environment: f.transport.environment,
        physical: request.environmentSource === "physical",
        ordinaryIncident: Boolean(request.incidentTransport),
        solarEnabled: sun.solarEnabled,
        sunDirection: Array.from(sun.sunDirectionWorld),
        sunCosHalfAngle: 1 / Math.sqrt(1 + radius * radius),
        sunTanAngularRadius: radius,
        viewMatrix: f.camera.viewMatrix,
        viewProjection: f.view.gpu_camera_state.viewProjectionMatrix,
        inverseViewProjection: f.view.gpu_camera_state.view_projection_matrix_inverse,
        physicalEpoch: {
          casterRevision: world.geometryCasterRevision,
          materialIdentity: world.materialIdentity,
          materialRevision: world.materialRevision,
          environmentRevision: f.lightingEnvironmentRevision,
          sunRevision: f.lightingSunRevision,
          hasMovingInstances: !!f.hasMovingInstances,
          movingBounds: f.movingCasterBounds ?? null
        },
        textureMappingGeneration: f.virtualTextures?.mappingGeneration(context.encoder as GPUCommandContext) ?? 0,
        frameIndex: f.frameIndex,
        width: request.internalWidth,
        height: request.internalHeight,
        depth,
        rt0: mrt?.rt0View,
        rt1: mrt?.rt1View,
        rt2: mrt?.rt2View,
        closurePool: mrt?.closurePoolBuffer,
        sunMask: sunShadowMask !== undefined ? resolveTextureView(resources.get(sunShadowMask)) : undefined,
        reflectionLobes: mrt?.reflectionLobesView,
        visibility: visible,
        primaryGather: owners.surface.primaryIncidentGather ?? undefined,
        cameraPosition: Array.from(f.view.gpu_camera_state.view_matrix_inverse.slice(12, 15)),
        cameraCut: f.temporalReset,
        opticalMap: opticalMap !== undefined ? resolveTextureView(resources.get(opticalMap)) : undefined,
        hzb: builtHzb !== undefined ? resolveTextureView(resources.get(builtHzb)) : undefined,
        sunShadow:
          f.unifiedShadowSun?.active && vsmSamplingConstants !== null && vsmAtlasDepth !== null
            ? {
                constants: resources.get(vsmSamplingConstants) as GPUBuffer,
                atlas: resolveTextureView(resources.get(vsmAtlasDepth))
              }
            : undefined,
        glassMask: glassMask !== undefined ? resolveTextureView(resources.get(glassMask)) : undefined,
        glassWinner: glassWinner !== undefined ? resolveTextureView(resources.get(glassWinner)) : undefined,
        residentClusters: request.glassPrimaryRaster
          ? nativeWinnerGeometry(f.job.prepared.execution, f.runtime).residentClusters
          : undefined,
        glassBounds:
          glassMask !== undefined
            ? {
                slots: f.runtime.activeSlots,
                instances: f.job.prepared.execution.instances,
                bounds: f.job.prepared.execution.worldBounds,
                optics: f.runtime.nativeMaterials!.publication.shadowOpticsBuffer!,
                count: f.runtime.instanceCount,
                projection: f.view.gpu_camera_state.viewProjectionMatrix,
                cameraPosition: Array.from(f.view.gpu_camera_state.view_matrix_inverse.slice(12, 15))
              }
            : undefined
      });
    });
    for (const id of [
      deferredSurfaceProduct,
      cameraBuffer,
      result.frame.depth,
      result.frame.visibilityKey,
      frameInstancesAfterShadow,
      result.frame.frameGeometry,
      lightRecords,
      surfaceEnvironment?.specular,
      surfaceEnvironment?.dfg,
      physicalEnvironmentSun,
      builtHzb,
      vsmSamplingConstants,
      vsmAtlasDepth,
      sunShadowMask
    ]) {
      if (id !== undefined && id !== null) {
        incident.read(id);
      }
    }
    if (request.incidentTransport) {
      incident.make_side_effect();
      incidentPass = incident;
    }
    if (request.exactOptical || request.glassOptical) {
      opticalMap = incident.create("Transport/current sparse authored delta index", {
        kind: "transient_texture",
        width: request.internalWidth,
        height: request.internalHeight,
        format: "r32uint",
        domain: "internal-full",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
    }
    if (request.glassOptical) {
      const raster = request.glassPrimaryRaster === true;
      glassMask = incident.create(
        raster ? "Transport/actual primary optical depth" : "Transport/conservative actual optical tile depth",
        {
          kind: "transient_texture",
          width: raster ? request.internalWidth : Math.ceil(request.internalWidth / 8),
          height: raster ? request.internalHeight : Math.ceil(request.internalHeight / 8),
          format: "depth32float",
          domain: raster ? "internal-full" : "tile",
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        }
      );
      if (raster) {
        glassWinner = incident.create("Transport/actual original-triangle primary optical winner", {
          kind: "transient_texture",
          width: request.internalWidth,
          height: request.internalHeight,
          format: "r32uint",
          domain: "internal-full",
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        });
      }
    }
  }

  const envInlineNoDebugView =
    request.debugView === undefined || request.debugView === RenderDebugViewValue.None;
  const envInlineAerialCandidate =
    usesDeferred &&
    plan.environmentResolve &&
    !frameHasOit(request) &&
    !cloudProducts &&
    !request.fog &&
    !request.hasGroundCover &&
    !request.hasImpostors &&
    request.physicalEnvironment === true &&
    request.aerialPerspective !== false &&
    envInlineNoDebugView;
  const envInlineAnalyticFogCandidate =
    usesDeferred &&
    plan.environmentResolve &&
    !frameHasOit(request) &&
    !cloudProducts &&
    request.fog === true &&
    fogRgbIntegrated === undefined &&
    fogParamsResource !== undefined &&
    opticalSkyIrradiance !== undefined &&
    opticalSkyView !== undefined &&
    physicalEnvironmentSun !== undefined &&
    !request.hasGroundCover &&
    !request.hasImpostors &&
    request.physicalEnvironment === true &&
    request.aerialPerspective !== false &&
    envInlineNoDebugView;
  const deferredLightingReads=()=>[
    deferredSurfaceProduct,opticalMap,cameraBuffer,result.frame.depth,builtHzb,gpuPreviousExposure,
    lightRecords,clusters?.parameters,clusters?.lookup,clusters?.data,
    surfaceEnvironment?.diffuse,surfaceEnvironment?.specular,surfaceEnvironment?.dfg,
    sunShadowMask,vsmSamplingConstants,vsmAtlasDepth,finalLighting,lightingRanges,
    physicalEnvironmentSun,atmosphereEnvironment,
    (envInlineAerialCandidate || envInlineAnalyticFogCandidate) ? ensureOpticalAerial() : undefined,
    envInlineAnalyticFogCandidate ? fogParamsResource : undefined,
    envInlineAnalyticFogCandidate ? opticalSkyIrradiance : undefined,
    envInlineAnalyticFogCandidate ? opticalSkyView : undefined,
    cloudProducts?.parameters,seedView,identity
  ];
  const declareDeferredLightingReads=(pass:{read(id:ResourceId):unknown})=>{
    for(const id of deferredLightingReads())if(id!==undefined&&id!==null)pass.read(id);
  };
  let frameAerialNegligible = false;
  const deferredResolveInput = (
    frame:SceneFrameBindings,
    resources:{get(id:ResourceId):unknown},
    command:GPUCommandContext,
  ):NativeSurfaceDeferredResolveInput => {
    const texture = (id:ResourceId):GPUTexture => {
      const value=resources.get(id) as GPUTexture & {gpu_texture?:GPUTexture};
      return value.gpu_texture??value;
    };
    const entries=nativeLightingEntries(frame,resources,{includeAo:true});
    appendLateResolveLightingEntries(frame,resources,entries,false);
    const aerialNegligible=!frame.view.environment.scene.physical_environment.aerialPerspectiveEnabled;
    const analyticFogEligible=Boolean(frame.fog?.enabled)&&!frame.fog!.froxelEnabled&&
      frame.fog!.integratedTransmittanceView==null&&frame.fog!.snapshot.height.maxDistance>0&&frame.fog!.snapshot.height.maxDistance<=500;
    frameAerialNegligible=!frame.fog?.enabled&&aerialNegligible;
    let inlineAerial: NativeSurfaceDeferredResolveInput["inlineAerial"];
    let inlineFog: NativeSurfaceDeferredResolveInput["inlineFog"];
    if (frame.transport.environment?.atmosphereView != null) {
      if (envInlineAerialCandidate) {
        if (!aerialNegligible) {
          inlineAerial = {
            transmittance: frame.transport.environment.luts.views.transmittance,
            aerialPerspective: frame.transport.environment.atmosphereView.aerialPerspective
          };
        }
      } else if (envInlineAnalyticFogCandidate) {
        if (!frame.fog?.enabled) {
          if (!aerialNegligible) {
            inlineAerial = {
              transmittance: frame.transport.environment.luts.views.transmittance,
              aerialPerspective: frame.transport.environment.atmosphereView.aerialPerspective
            };
          }
        } else if (analyticFogEligible) {
          const fogParamsBuf = resources.get(fogParamsResource!) as GPUBuffer;
          const fogPre = owners.environmentResolve.encodeFogFramePrecompute(command, {
            camera: resources.get(cameraBuffer) as GPUBuffer,
            environment: resources.get(physicalEnvironmentSun!) as GPUBuffer,
            transmittance: frame.transport.environment.luts.views.transmittance,
            skyView: resolveTextureView(resources.get(opticalSkyView!)),
            fogParams: fogParamsBuf,
            skyIrradiance: resolveTextureView(resources.get(opticalSkyIrradiance!))
          });
          if (fogPre !== null) {
            if (!aerialNegligible) {
              inlineAerial = {
                transmittance: frame.transport.environment.luts.views.transmittance,
                aerialPerspective: frame.transport.environment.atmosphereView.aerialPerspective
              };
            }
            inlineFog = {
              fogParams: fogParamsBuf,
              fogFrame: fogPre.buffer,
              inscatterView: fogPre.inscatterView,
              horizonView: fogPre.horizonView
            };
          }
        }
      }
    }
    return {
          lightingEntries: entries,
          incidentSamples:request.incidentTransport?frame.transport.world.incident!.product(request.exactOptical&&opticalMap!==undefined?texture(opticalMap):undefined):undefined,
          primaryVisibility:frame.transport.world.primaryVisibility&&frame.transport.world.query?{owner:frame.transport.world.primaryVisibility,snapshot:frame.transport.world.query}:undefined,
          depthPyramid: builtHzb !== undefined ? texture(builtHzb) : undefined,
          sunShadowMask: sunShadowMask !== undefined ? texture(sunShadowMask) : undefined,
          hasActiveSunShadows: sunShadowMask !== undefined,
          hasActiveLocalLightWork:
            frame.transport.world.lights.activeLocalLightIds.length > 0 ||
            frame.transport.world.lights.hasDirectionalLights,
          hasActiveLocalShadows: Boolean(frame.localVsm?.active),
              hasIndependentSourceClosures: frame.runtime.nativeMaterials?.hasDeferredIndependent === true,
          hasDeferredFractionalF90: frame.runtime.nativeMaterials?.hasDeferredFractionalF90 === true,
          independentSourceShadowsRequired: frame.independentSourceShadowsRequired,
          hasAuthoredSourceRadiometry: frame.transport.world.lights.hasAuthoredSourceRadiometry,
          authoredSourceShadowsRequired: frame.authoredSourceShadowsRequired,
          hasShadowedRectAreaLights: frame.transport.world.lights.hasShadowedRectAreaLights,
          hasShadowedSpotCoverageRisk: frame.transport.world.lights.hasArmedShadowedSpotSources,
          hasShadowedLocalSources: frame.transport.world.lights.hasShadowedLocalSources,
          hasUnshadowedRectAreaLights: frame.transport.world.lights.hasUnshadowedRectAreaLights,
          hasPunctualLocalLights: frame.transport.world.lights.hasPunctualLocalLights,
          activeShadowedRectAreaLightCount: frame.transport.world.lights.activeShadowedRectAreaLightCount,
          hasDirectionalLights: frame.transport.world.lights.hasDirectionalLights,
          admittedLocalLightCount: frame.transport.world.lights.activeLocalLightIds.length,
          hasMovingInstances: frame.hasMovingInstances === true,
          autoExposureEnabled: frame.autoExposureEnabled === true,
          preExposure: frame.autoExposureEnabled === true ? undefined : frame.preExposure.multiplier,
          cameraUnjitteredViewProj: frame.unjitteredViewProj ?? frame.view.gpu_camera_state.viewProjectionMatrix,
          lightRevision: frame.transport.world.lights.publicationRevision,
          lightTopologyRevision: frame.transport.world.lights.publicationTopologyRevision,
          frameIndex: frame.aoSampleIndex,
          temporalSeedView: resources.get(seedView) as GPUBuffer,
          temporalIdentity: texture(identity),
          temporalJitter: frame.frameJitter ?? [0, 0],
          previousDepth: frame.previousDepth?.gpu_texture,
          command,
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
                  giActive: false,
                  mode: frame.ambientOcclusion.mode
                },
          inlineAerial,
          inlineFog
        };
  };

  if (usesDeferred) {
    const resolveNode = graph.withStage("surface", "NativeSurface", () =>
      graph.add("NativeSurface/DeferredResolve", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        const texture = (id: ResourceId): GPUTexture => {
          const resource = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
          return resource.gpu_texture ?? resource;
        };
        const command = context.encoder as GPUCommandContext;
        owners.surface.encodeDeferredResolve(command.gpu_encoder,deferredResolveInput(frame,resources,command));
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
    declareDeferredLightingReads(resolveNode);
    if (incidentPass !== undefined) {
      resolveNode.dependsOn(incidentPass);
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
      clusters?.lookup,
      finalLighting,
      lightingRanges,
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
        const physicalSun = frame.transport.environment !== null;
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
          const physicalSun = frame.transport.environment !== null;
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
  const hasOit = frameHasOit(request);
  const hasSeparateTranslucency = frameHasSeparateTranslucency(request);
  const aoTemporalPreview = request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal;
  const surfaceHdr = nativeHdr;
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
    // Forward receiver bindings are published by the actual NativeTransparency
    // owner after its same-command raster/query; never borrow opaque probe depth.
    if (frame.transport.environment) {
      const sampler = owners.transparency.airSampler;
      entries.push(
        { binding: 14, resource: frame.transport.environment.luts.views.transmittance },
        { binding: 19, resource: frame.transport.environment.atmosphereView!.aerialPerspective },
        { binding: 20, resource: sampler }
      );
      if (!request.hasLit) {
        entries.push({ binding: 12, resource: { buffer: frame.transport.environment.parameters } });
      }
      if (frame.fogOwner !== undefined) {
        entries.push(
          { binding: 23, resource: { buffer: frame.fog?.parametersBuffer ?? frame.fogOwner.parameters } },
          { binding: 24, resource: frame.fog?.integratedView ?? frame.fogOwner.integratedView },
          { binding: 25, resource: frame.transport.environment.luts.views.irradiance },
          ...(request.fogRgbExtinction&&fogRgbIntegrated!==undefined?[{binding:26,resource:resolveTextureView(resources.get(fogRgbIntegrated))}]:[])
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
          lightingEntries: entries,
          virtualFeedback: frame.virtualTextures?.frameFeedback
        });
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

    ]) {
      if (id !== undefined && id !== null) {
        transparent.read(id);
      }
    }
    if (vtFeedback !== undefined) {
      vtFeedback = transparent.write(vtFeedback);
    }
  }
  if (vtFeedback !== undefined && !hasSeparateTranslucency) {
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
  let finalHdr = !plan.environmentResolve
    ? surfaceHdr
    : graph.withStage("environment-resolve", "environment", () => {
        const source =
          request.environmentSource === "authored"
            ? graph.import_resource(
                "authored-background-radiance-mips",
                { kind: "imported" },
                bind(
                  "authored-background-radiance-mips",
                  (bindings) => bindings.transport.world.lights.authoredIbl.backgroundTexture
                )
              )
            : undefined;
        // SolidGlassRefraction consumes post-sky+fog finalHdr (never pre-sky HDR), so refractive
        // scenes without OIT/clouds/fog/aerial can run Sky-Only Early-Z directly in-place on NativeSurface/HDR.
        const envSkyOnlyInPlace =
          usesDeferred &&
          !hasOit &&
          !finalTemporal &&
          !cloudProducts &&
          !request.fog &&
          !request.hasGroundCover &&
          !request.hasImpostors &&
          (!request.physicalEnvironment || request.aerialPerspective === false);
        const envInPlaceAerial =
          !envSkyOnlyInPlace &&
          usesDeferred &&
          !hasOit &&
          !finalTemporal &&
          !cloudProducts &&
          !request.hasGroundCover &&
          !request.hasImpostors &&
          request.physicalEnvironment === true &&
          fogRgbIntegrated === undefined;
        return owners.environmentResolve.addToGraph(graph, {
          scene: surfaceHdr,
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
            ? { ...cloudProducts, selection: bind("cloud-selection", (f) => f.transport.environment!.clouds!) }
            : undefined,
          temporal: finalTemporal,
          settings: bind("environment-resolve-settings", (bindings) => bindings.authoredBackground!),
          analyticFastFog: bind("env-resolve-analytic-fast-fog", (bindings) => ({
            enabled: Boolean(
              bindings.fog?.enabled &&
                !bindings.fog.froxelEnabled &&
                bindings.fog.integratedTransmittanceView == null &&
                bindings.fog.snapshot.height.maxDistance > 0 &&
                bindings.fog.snapshot.height.maxDistance <= 500
            )
          })),
          skyOnlyInPlace: envSkyOnlyInPlace,
          inPlaceAerial: envInPlaceAerial,
          skipOpaqueAerial:
            envInlineAerialCandidate || envInlineAnalyticFogCandidate
              ? () => owners.surface.lastDeferredAppliedInlineAerial || frameAerialNegligible
              : undefined
        });
      });
  if(request.glassOptical&&opticalMap!==undefined){
    const priorHdr=finalHdr,priorResponse=reactive;
    const compose=graph.add("Optical/current actual glass composite",nativeFrame,(data,resources,context)=>{
      const f=data.bindings;const owner=f.transport.world.incident;if(!owner)throw new Error("Current optical production unavailable");
      const tex=(id:ResourceId)=>{const a=resources.get(id) as GPUTexture&{gpu_texture?:GPUTexture};return a.gpu_texture??a;};
      owner.compositeGlass(context.encoder as GPUCommandContext,tex(opticalMap!),tex(priorHdr),tex(priorResponse),resources.get(gpuPreviousExposure) as GPUBuffer);
    });
    compose.read(opticalMap);compose.read(gpuPreviousExposure);compose.read(priorHdr);compose.read(priorResponse);
    finalHdr=compose.write(priorHdr);reactive=compose.write(priorResponse);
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
          lightingEntries: entries,
          virtualFeedback: frame.virtualTextures?.frameFeedback
        });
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
            resetHistory: temporalPolicy === "bypass" || frame.temporalReset === true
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
  if (request.capturePhysicalComposite && request.debugView === RenderDebugViewValue.None) {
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
            cloudParametersBuffer: f.transport.environment?.clouds?.parameters,
            cloudBsmView: f.transport.environment?.clouds?.bsm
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
  const debugColor =
    (aoTemporalPreview ? reconstructedRadiance : null) ??
    (request.debugView !== undefined && request.debugView !== RenderDebugViewValue.None
      ? graph.withStage("debug-view", "debug", () =>
          owners.debug.addToGraph(
            graph,
            request.debugView!,
            {
              visibilityKey: result.frame.visibilityKey,
              nativeSurface:
                graph.getResourceNode(finalHdr).resource_id === graph.getResourceNode(nativeHdr).resource_id
                  ? finalHdr
                  : nativeHdr,
              packedVisibility: result.debugResolve,
              depth: sceneDepth,
              hzb: builtHzb ?? null,
              worldTransport: bind("world-transport-debug", (bindings) => ({
                resolve: () => {
                  const rt2Tex = owners.surface.lastProducts?.deferredGbuf?.rt2 ?? null;
                  const worldHandles = bindings.transport.world.incident?.diagnosticHandles()?.world ?? null;
                  const invVp = bindings.view.gpu_camera_state.view_projection_matrix_inverse;
                  return {
                    rt2View: rt2Tex ? rt2Tex.createView() : null,
                    invViewProjection: invVp instanceof Float32Array ? invVp : new Float32Array(invVp),
                    exposure: bindings.preExposure.multiplier,
                    world: worldHandles
                  };
                }
              })),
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
  plan: SceneFrameShape,
  graph: FrameGraph,
  bind: SceneBind,
  owners: SceneFrameGraphOwners,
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
  const windField=windImported; // scene-scoped real wind publication already encoded before graph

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
  const hzbCurrent = plan.buildHzb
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
