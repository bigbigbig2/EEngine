import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import { isSssrProfile, sssrReceiverStride } from "../reflections/SssrAbi.js";
import {
  isSssrDebug,
  sssrDiagnosticMode,
  sssrSignalCaptureMode,
  type SssrDebug
} from "../reflections/SssrDebug.js";
import { addFinalPixelSolarPublication } from "../environment/FinalPixelSolarPublication.js";
import { VSM_FILTER_NOISE_PHASES } from "../../gpu/GpuVsmFilterAbi.js";
import { nativeWinnerGeometry } from "../MeshletBucketRaster.js";
import { nativeSurfacePhysicalSunEntries } from "../../shaders/native_surface_lighting.js";
import { FrameGraph, FrameGraphBindingLayout, type CompiledFrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import type { VisibilityFeature, PackedVisibilityOutputs } from "../features/VisibilityFeature.js";
import type { SurfacePresentPass } from "../surface/SurfacePresentPass.js";
import type { NativeSurface } from "../surface/NativeSurface.js";
import type { RenderDebugViewPass } from "../passes/RenderDebugViewPass.js";
import type { RenderDebugViewResources } from "../passes/RenderDebugViewPass.js";
import { RenderDebugView as RenderDebugViewValue } from "../../debug/RenderDebugView.js";
import type { NativeTemporalSeed } from "../temporal/NativeTemporalSeed.js";
import type { GpuRadiometryPass } from "../temporal/GpuRadiometryPass.js";
import type { BloomPass } from "../passes/BloomPass.js";
import type { LocalLightWorkGenerator } from "../lighting/LocalLightWorkGenerator.js";
import type { VisibilityCounterPass } from "../passes/VisibilityCounterPass.js";
import type { PhysicalSkyPass } from "../passes/PhysicalSkyPass.js";
import type { AuthoredEnvironmentBackgroundPass } from "../passes/AuthoredEnvironmentBackgroundPass.js";
import type { AerialPerspectivePass } from "../passes/AerialPerspectivePass.js";
import type { XeGtaoPreparationPass } from "../ao/XeGtaoPreparationPass.js";
import type { XeGtaoMainPass } from "../ao/XeGtaoMainPass.js";
import type { XeGtaoDenoisePass } from "../ao/XeGtaoDenoisePass.js";
import { xeGtaoNoiseIndex } from "../ao/XeGtaoNoise.js";
import type { VsmDepthBoundsPass } from "../vsm/VsmDepthBoundsPass.js";
import type { VsmReceiverDemandPass } from "../vsm/VsmReceiverDemandPass.js";
import type { VsmAllocatePagesPass } from "../vsm/VsmAllocatePagesPass.js";
import type { VsmAtlasRasterPass } from "../vsm/VsmAtlasRasterPass.js";
import type { VsmInvalidationPass } from "../vsm/VsmInvalidationPass.js";
import type { VsmAllocationFrame } from "../vsm/VsmResidency.js";
import type { EmptyFrameBindings, FrameProgramBindings, SceneFrameBindings } from "./FrameProgramBindings.js";
import { frameTemporalPolicy, type FrameProgram, type FrameProduct } from "./FrameProgram.js";
import { counterByteOffset } from "../../debug/GpuFrameCounters.js";

export type FrameProgramOwners = Readonly<{
  diagnosticLayoutKey?: string;
  visibilityCounter?: VisibilityCounterPass;
  visibilityDiagnostics?: boolean;
  sssrDebug: SssrDebug;
  visibility: VisibilityFeature;
  temporalSeed: NativeTemporalSeed;
  surface: NativeSurface;
  radiometry: GpuRadiometryPass;
  bloom: BloomPass;
  present: SurfacePresentPass;
  debug: RenderDebugViewPass;
  sky: PhysicalSkyPass | null;
  authoredBackground: AuthoredEnvironmentBackgroundPass;
  aerial: AerialPerspectivePass | null;
  localLightWork: LocalLightWorkGenerator;
  xeGtaoPreparation: XeGtaoPreparationPass;
  xeGtaoMain: XeGtaoMainPass;
  xeGtaoDenoise: XeGtaoDenoisePass;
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
  if (request.physicalEnvironment && (owners.sky === null || owners.aerial === null)) {
    throw new Error("Physical Environment requires Sky and Aerial producers");
  }
  const layout = new FrameGraphBindingLayout<SceneFrameBindings>();
  const bind = <T extends object>(name: string, resolve: (bindings: SceneFrameBindings) => T): T =>
    layout.slot(name, initial, resolve);
  const graph = new FrameGraph("Renderer/visibility-frame");
  graph.programKey = plan.key;
  graph.diagnosticLayoutKey = owners.diagnosticLayoutKey ?? "none";
  const { result, cameraBuffer, builtHzb } = lowerVisibility(plan, graph, bind, owners);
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
  const instances = graph.import_resource(
    "scene-instances",
    { kind: "imported", label: "published instance records" },
    bind("scene-instances", (bindings) => bindings.job.scene.instances)
  );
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
          contentVersion
        }))
      )
    );
    const depthRange = casterInvalidation.depthRange;
    vsmDepthRange = depthRange;
    const demand = graph.withStage("vsm", "vsmReceiverDemand", () =>
      owners.vsmReceiverDemand.addToGraph(
        graph,
        bind("vsm-receiver-job", (bindings) => ({
          width: result.frame.domain.width,
          height: result.frame.domain.height,
          camera: cameraBuffer,
          depth: result.frame.depth,
          visibilityKey: result.frame.visibilityKey,
          instances,
          meshletWork: result.frame.meshletWork.records,
          depthRange,
          frame: vsmFrame,
          resources: vsmOwner,
          generation: bindings.vsmFrame!.generation,
          filterNoiseWordOffset: bindings.finalPixelLighting!.plan.filterNoiseOffset / 4,
          accumulate: !bindings.vsmFirstView,
          filterPhase: temporalFilterEnabled ? bindings.frameIndex % VSM_FILTER_NOISE_PHASES : 0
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
            frame: vsmFrame
          }))
        )
      );
      vsmRequested = vsmAllocation.admitted;
    }
  }
  const materialRecords = graph.import_resource(
    "material-records",
    { kind: "imported", label: "published material records" },
    bind("material-records", (bindings) => bindings.runtime.materialResources.materialRecords)
  );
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
        return shadow.work.queue;
      })
    );
    const shadowInstances = graph.import_resource(
      "shadow-frame-instances",
      { kind: "imported" },
      bind("shadow-frame-instances", (bindings) => {
        const shadow = bindings.job.prepared.shadowGeometry;
        if (!shadow) throw new Error("VSM requires Shadow Geometry instance publication");
        return shadow.instances.records;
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
          frameInstances: shadowInstances,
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
    const atlas = graph.withStage("vsm", "vsmAtlasRaster", () =>
      owners.vsmAtlasRaster.addToGraph(
        graph,
        bind("vsm-atlas-job", (bindings) => ({
          meshletWork: shadow.meshletWork,
          meshletBounds: shadow.meshletBounds,
          workCapacity: bindings.job.prepared.shadowGeometry!.work.capacity,
          publication: {
            runtime: bindings.runtime,
            assets: bindings.job.assets,
            vertices: bindings.job.prepared.workSet.frameVertices,
            meshletWork: bindings.job.prepared.shadowGeometry!.work.queue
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
          materials: materialRecords,
          productHeap: virtualMetadata,
          productBanks: virtualBanks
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
  const lightRecords = needsDirectLight
    ? graph.import_resource(
        "light-records",
        { kind: "imported", label: "scene light records" },
        bind("light-records", (bindings) => bindings.view.environment.lights.buffer_data)
      )
    : undefined;
  const physicalEnvironmentSun = !request.physicalEnvironment
    ? undefined
    : graph.import_resource(
        "physical-environment-sun",
        { kind: "imported", label: "Physical Environment Sun" },
        bind("physical-environment-sun", (bindings) => bindings.environment!.parameters)
      );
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
  if (finalLighting !== undefined && physicalEnvironmentSun !== undefined) {
    const solarSource = graph.import_resource(
      "Physical Sun/original transmittance",
      { kind: "imported" },
      bind("final-solar-source", (bindings) => bindings.environment!.luts.transmittanceTexture)
    );
    finalLighting = addFinalPixelSolarPublication(graph, {
      transmittance: solarSource,
      target: finalLighting,
      plan: bind("final-lighting-plan", (bindings) => bindings.finalPixelLighting!.plan)
    });
  }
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
              visibility: result.frame.visibilityKey,
              depth: result.frame.depth,
              database: lightRecords,
              lookup: finalLighting
            }
          )
        );
  const temporalAoConsumer =
    temporalFilterEnabled &&
    (request.debugView === undefined ||
      request.debugView === RenderDebugViewValue.None ||
      request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal);
  const aoProducts =
    request.aoProfile !== "off"
      ? (() => {
          if (!plan.stages.includes("xe-gtao") || !plan.products.includes("indirect-visibility")) {
            throw new Error("Frame Program omitted the requested XeGTAO producer");
          }
          const prepared = graph.withStage("xe-gtao", "xeGtaoPreparation", () =>
            owners.xeGtaoPreparation.addToGraph(graph, {
              width: result.frame.domain.width,
              height: result.frame.domain.height,
              depth: result.frame.depth,
              frame: bind("xe-gtao-frame", (bindings) => ({
                camera: bindings.view.gpu_camera_state,
                radiusMeters: bindings.ambientOcclusion.radiusMeters,
                metersPerWorldUnit: bindings.ambientOcclusion.metersPerWorldUnit,
                strength: bindings.ambientOcclusion.strength,
                tuning: {
                  finalValuePower: bindings.ambientOcclusion.finalValuePower,
                  radiusMultiplier: bindings.ambientOcclusion.radiusMultiplier,
                  falloffRange: bindings.ambientOcclusion.falloffRange,
                  sampleDistributionPower: bindings.ambientOcclusion.sampleDistributionPower,
                  thinOccluderCompensation: bindings.ambientOcclusion.thinOccluderCompensation,
                  depthMipSamplingOffset: bindings.ambientOcclusion.depthMipSamplingOffset
                },
                noiseIndex: xeGtaoNoiseIndex(
                  bindings.frameIndex,
                  temporalAoConsumer,
                  bindings.ambientOcclusion.denoisePasses
                )
              }))
            })
          );
          const main = graph.withStage("xe-gtao", "xeGtaoMain", () =>
            owners.xeGtaoMain.addToGraph(graph, {
              prepared,
              quality:
                request.aoProfile === "directional-medium"
                  ? "medium"
                  : request.aoProfile === "directional-ultra"
                    ? "ultra"
                    : "high"
            })
          );
          const visibility = graph.withStage("xe-gtao", "xeGtaoDenoise", () =>
            owners.xeGtaoDenoise.addToGraph(graph, {
              prepared,
              main,
              denoisePasses: request.aoDenoisePasses
            })
          );
          const descriptor = graph.getDescriptor(visibility.directionalTexture);
          if (
            descriptor?.kind !== "transient_texture" ||
            descriptor.format !== "r32uint" ||
            visibility.width !== result.frame.domain.width ||
            visibility.height !== result.frame.domain.height
          ) {
            throw new Error("XeGTAO final visibility has an invalid directional texture shape");
          }
          return { prepared, main, visibility };
        })()
      : undefined;
  const directionalAo = aoProducts?.visibility.directionalTexture;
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
  const surfaceEnvironment = request.authoredEnvironment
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
          bind("lighting-authored-dfg", (bindings) => bindings.view.environment.lights.authoredIbl.views.dfg)
        )
      }
    : !request.physicalEnvironment
      ? undefined
      : {
          diffuse: graph.import_resource(
            "Lighting/sky diffuse irradiance",
            { kind: "imported" },
            bind("lighting-sky-diffuse", (bindings) => bindings.environment!.ibl.views.diffuse)
          ),
          specular: graph.import_resource(
            "Lighting/sky filtered specular",
            { kind: "imported" },
            bind("lighting-sky-specular", (bindings) => bindings.environment!.ibl.views.specular)
          ),
          dfg: graph.import_resource(
            "Lighting/DFG",
            { kind: "imported" },
            bind("lighting-dfg", (bindings) => bindings.environment!.ibl.views.dfg)
          )
        };
  if (request.hasLit && (lightRecords === undefined || clusters === undefined)) {
    throw new Error("Native Surface requires LocalLightWork providers");
  }
  const bindSeed = <T extends object>(name: string, resolve: (runtime: NativeTemporalSeed) => T): T =>
    bind(`native-temporal/${name}`, (bindings) => resolve(bindings.temporalSeed));
  const seedProducts = owners.temporalSeed.importProducts(graph, bindSeed);
  const nativeFrame = bind("native-surface-frame", (bindings) => ({ bindings }));
  let reflectionSurface = -1;
  let reflectionCapture = -1;
  let nativeHdr = -1;
  let giResidual: ResourceId | undefined;
  let reactive = -1;
  let seed = -1;
  let identity = -1;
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
  let giField: ResourceId | undefined;
  let giRequests: ResourceId | undefined;
  let giPreparation: ResourceId | undefined;
  if (request.surfaceCacheGi) {
    const gi = graph.withStage("surface-cache-gi", "SCGI", () =>
      graph.add("SCGI/world transport and directional field", nativeFrame, (data, resources, context) => {
        const frame = data.bindings;
        frame.scgi!.owner.encode(
          frame.scgi!,
          frame.job,
          resolveTextureView(resources.get(result.frame.visibilityKey))
        );
      })
    );
    for (const id of [
      cameraBuffer,
      instances,
      result.frame.visibilityKey,
      result.frame.depth,
      result.frame.meshletWork.records,
      result.frame.frameInstances,
      result.frame.frameGeometry,
      vertexPayload,
      lightRecords,
      surfaceEnvironment?.specular,
      atmosphereEnvironment,
      physicalEnvironmentSun,
      virtualMetadata,
      ...(virtualBanks ?? []),
      ...vtResources
    ]) {
      if (id !== undefined) {
        gi.read(id);
      }
    }
    if (vtFeedback !== undefined) {
      vtFeedback = gi.write(vtFeedback);
    }
    // Imported compound products keep topology independent of segment count.
    // Their existing owners retain all physical buffers; the graph records
    // the complete macro dependency, including late-bound history roles.
    gi.write(
      graph.import_resource(
        "SCGI/query scene and delayed working-set feedback",
        { kind: "imported" },
        bind("scgi-query", (bindings) => bindings.scgi!.query)
      )
    );
    gi.read(
      graph.import_resource(
        "SCGI/previous numeric and immutable field",
        { kind: "imported" },
        bind("scgi-history", (bindings) => ({
          numeric: bindings.scgi!.transaction.publication.previousNumeric,
          field: bindings.scgi!.transaction.publication.previousWorldField,
          receivers: bindings.scgi!.transaction.publication.previousReceiverSnapshot
        }))
      )
    );
    if (request.surfaceCacheGiGather) {
      giRequests = gi.write(
        graph.import_resource(
          "SCGI/exact source requests and direction mapping",
          { kind: "imported" },
          bind("scgi-gather-requests", (bindings) => bindings.scgi!.gather!.owner.work)
        )
      );
      gi.read(
        graph.import_resource(
          "SCGI/previous independent residual and probe history",
          { kind: "imported" },
          bind("scgi-gather-previous", (bindings) => ({
            probes: bindings.scgi!.gather!.previous,
            residual: bindings.scgi!.gather!.previousResidual
          }))
        )
      );
      giResidual = gi.write(
        graph.import_resource(
          "SCGI/current reprojected signed residual",
          { kind: "imported" },
          bind("scgi-gather-current", (bindings) => bindings.scgi!.gather!.residual)
        )
      );
    }
    const giWorld = graph.import_resource(
      "SCGI/ordered topology and current numeric state",
      { kind: "imported" },
      bind("scgi-world", (bindings) => bindings.scgi!.transaction.publication.world)
    );
    gi.read(giWorld);
    gi.write(giWorld);
    gi.write(
      graph.import_resource(
        "SCGI/next immutable numeric role",
        { kind: "imported" },
        bind("scgi-next-numeric", (bindings) => bindings.scgi!.transaction.publication.candidateNumeric)
      )
    );
    gi.write(
      graph.import_resource(
        "SCGI/private scratch anchors and cache arguments",
        { kind: "imported" },
        bind("scgi-scratch", (bindings) => ({
          scratch: bindings.scgi!.transaction.publication.privateScratch,
          anchors: bindings.scgi!.transaction.publication.anchors,
          supportOccupancy: bindings.scgi!.transaction.publication.supportOccupancy,
          cacheArguments: bindings.scgi!.transaction.publication.queryBatch,
          transport: bindings.scgi!.owner.graphWork(bindings.scgi!)
        }))
      )
    );
    giField = gi.write(
      graph.import_resource(
        "SCGI/directional field",
        { kind: "imported" },
        bind("scgi-field", (bindings) => ({
          field: bindings.scgi!.transaction.publication.candidateWorldField,
          receivers: bindings.scgi!.transaction.publication.receiverSnapshot
        }))
      )
    );
  }
  const native = graph.withStage("surface", "NativeSurface", () =>
    graph.add("NativeSurface/native opaque", nativeFrame, (data, resources, context) => {
      const frame = data.bindings;
      const material = frame.runtime.nativeMaterials!;
      const texture = (id: ResourceId): GPUTexture => {
        const resource = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
        return resource.gpu_texture ?? resource;
      };
      const entries: GPUBindGroupEntry[] = [];
      if (request.kind !== "scene") {
        throw new Error("Native Surface requires a scene");
      }
      if (request.hasLit) {
        entries.push(
          { binding: 0, resource: { buffer: resources.get(lightRecords!) as GPUBuffer } },
          { binding: 1, resource: { buffer: resources.get(clusters!.parameters) as GPUBuffer } },
          {
            binding: 2,
            resource: {
              buffer:
                frame.scgi == null
                  ? (resources.get(clusters!.lookup) as GPUBuffer)
                  : frame.finalPixelLighting!.nativeBuffer
            }
          },
          { binding: 9, resource: { buffer: resources.get(lightingRanges!) as GPUBuffer } },
          { binding: 3, resource: { buffer: resources.get(clusters!.data) as GPUBuffer } },
          ...(surfaceEnvironment === undefined
            ? owners.surface.absentEnvironmentEntries
            : [
                { binding: 5, resource: resolveTextureView(resources.get(surfaceEnvironment.diffuse)) },
                { binding: 6, resource: resolveTextureView(resources.get(surfaceEnvironment.specular)) },
                { binding: 7, resource: resolveTextureView(resources.get(surfaceEnvironment.dfg)) },
                {
                  binding: 15,
                  resource: request.authoredEnvironment
                    ? frame.view.environment.lights.authoredIbl.sampler
                    : frame.environment!.ibl.sampler
                }
              ]),
          ...owners.surface.neutralLightingEntries.map((entry) => {
            if (entry.binding === 8 && vsmSamplingConstants !== null) {
              return { binding: 8, resource: { buffer: resources.get(vsmSamplingConstants) as GPUBuffer } };
            }
            if (entry.binding === 10 && vsmAtlasDepth !== null) {
              return { binding: 10, resource: resolveTextureView(resources.get(vsmAtlasDepth)) };
            }
            if (entry.binding === 11 && directionalAo !== undefined) {
              return { binding: 11, resource: resolveTextureView(resources.get(directionalAo)) };
            }
            return entry;
          })
        );
        if (frame.environment !== null) {
          entries.push(
            ...nativeSurfacePhysicalSunEntries({
              parameters: frame.environment.parameters
            })
          );
        }
      }
      owners.surface.prepareFrameNow({
        scgi:
          frame.scgi == null
            ? undefined
            : {
                publication: frame.scgi.transaction.publication,
                lighting: frame.finalPixelLighting!,
                command: context.encoder as GPUCommandContext,
                debug: frame.scgi.settings.debug,
                lightingChanged: frame.scgi.lightingChanged,
                gather: frame.scgi.gather
              },
        virtualFeedback: frame.virtualTextures?.frameFeedback,
        width: request.internalWidth,
        height: request.internalHeight,
        generation: 1,
        generationSource: frame.job.prepared.workSet.meshletWorkCandidate!.queue,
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
        reflections:
          reflectionSurface < 0
            ? undefined
            : {
                receivers: resources.get(reflectionSurface) as GPUBuffer,
                maxAlpha: frame.screenSpaceReflections.maxRoughness ** 2,
                lobeCount: request.reflectionProfile === "base" ? 1 : 2
              },
        visibility: texture(result.frame.visibilityKey),
        depth: frame.depth.gpu_texture,
        reactive: texture(reactive),
        temporal: {
          seed: texture(seed),
          identity: texture(identity),
          view: frame.temporalSeed.frame.view
        },
        geometry: nativeWinnerGeometry(
          frame.job.assets,
          frame.job.prepared.workSet.frameVertices,
          resources.get(result.frame.meshletWork.records) as GPUBuffer,
          resources.get(result.frame.frameInstances) as GPUBuffer,
          frame.runtime
        ),
        publication: material.publication,
        routes: material.routes,
        lightingEntries: entries
      });
      const command = context.encoder as GPUCommandContext;
      owners.surface.encode(command.gpu_encoder);
      if (frameTemporalPolicy(request) === "bypass") {
        frame.temporalSeed.acceptSurfaceWrite(command, {
          seed: texture(seed),
          response: texture(reactive),
          identity: texture(identity)
        });
      }
    })
  );
  if (request.surfaceCacheGi) {
    native.write(
      graph.import_resource(
        "SCGI/Native complete directory window",
        { kind: "imported" },
        bind("scgi-native-directory", (bindings) => bindings.finalPixelLighting!.nativeBuffer)
      )
    );
    native.write(lightingRanges!);
  }
  if (giRequests !== undefined) {
    // Native consumes GPU requests and drains each physical window into the
    // same GI-owned publication before its directory is reused.
    native.read(giRequests);
    giPreparation = native.write(giRequests);
  }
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
    result.frame.meshletWork.records,
    result.frame.frameInstances,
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
    directionalAo,
    vsmSamplingConstants,
    vsmAtlasDepth,
    vsmContentVersion,
    lightingRanges,
    giField,
    giResidual,
    physicalEnvironmentSun,
    atmosphereEnvironment,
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
  if (isSssrProfile(request.reflectionProfile)) {
    reflectionSurface = native.create("SSSR/Native receiver", {
      kind: "transient_buffer",
      size:
        request.internalWidth *
        request.internalHeight *
        sssrReceiverStride(request.reflectionProfile === "base" ? 1 : 2),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
  }
  reactive = native.write(seedProducts.response);
  seed = native.write(seedProducts.seed);
  identity = native.write(seedProducts.identity);
  if (request.surfaceCacheGiGather) {
    const gatherHdr = nativeHdr;
    const gather = graph.withStage("surface-cache-gi-gather", "SCGI", () =>
      graph.add("SCGI/surface-cache-gi-gather", nativeFrame, (data, resources) => {
        const frame = data.bindings;
        frame.scgi!.owner.encodeGather(frame.scgi!);
        const output = resources.get(gatherHdr) as GPUTexture & { gpu_texture?: GPUTexture };
        frame.scgi!.gather!.owner.encodeDebug(
          frame.scgi!.gather!,
          output.gpu_texture ?? output,
          resources.get(gpuPreviousExposure) as GPUBuffer
        );
      })
    );
    gather.read(nativeHdr);
    gather.read(gpuPreviousExposure);
    gather.read(giField!);
    gather.read(giPreparation!);
    gather.read(result.frame.visibilityKey);
    gather.read(result.frame.meshletWork.records);
    gather.read(result.frame.frameInstances);
    gather.read(result.frame.frameGeometry);
    gather.read(vertexPayload);
    gather.read(lightRecords!);
    for (const resource of [
      ...vtResources,
      virtualMetadata,
      ...(virtualBanks ?? []),
      physicalEnvironmentSun,
      atmosphereEnvironment
    ]) {
      if (resource !== undefined && resource !== null) {
        gather.read(resource);
      }
    }
    if (vtFeedback !== undefined) {
      vtFeedback = gather.write(vtFeedback);
    }
    gather.write(
      graph.import_resource(
        "SCGI/next signed residual probe history and source",
        { kind: "imported" },
        bind("scgi-gather-next", (bindings) => bindings.scgi!.gather!)
      )
    );
    gather.make_side_effect();
    nativeHdr = gather.write(nativeHdr);
  }
  if (vtFeedback !== undefined) {
    const finish = graph.withStage("surface", "VirtualTexture", () =>
      graph.add("VT/feedback finalize and delayed readback", nativeFrame, (data, _resources, context) => {
        if (data.bindings.finalizeVirtualTexture) {
          data.bindings.virtualTextures!.finishFeedback(context.encoder as GPUCommandContext);
        }
      })
    );
    finish.write(vtFeedback);
    finish.make_side_effect();
  }
  const temporalPolicy = frameTemporalPolicy(request);
  const temporalDebug =
    request.debugView === RenderDebugViewValue.Velocity ||
    request.debugView === RenderDebugViewValue.HistoryValidity ||
    request.debugView === RenderDebugViewValue.Reactive;
  // Color resolve and demanded debug classification share one exact history
  // import and late-bound role instead of publishing duplicate products.
  const previousIdentity =
    temporalPolicy !== "bypass" || temporalDebug || reflectionSurface >= 0
      ? graph.import_resource(
          "Temporal/previous identity",
          { kind: "imported", domain: "internal-full" },
          bindSeed("previous-identity", (owner) => owner.frame.previousIdentity)
        )
      : undefined;
  const temporalMask =
    temporalPolicy !== "bypass" || temporalDebug
      ? graph.withStage("temporal-classification", "temporalSeed", () =>
          owners.temporalSeed.addClassification(
            graph,
            { seed, response: reactive, identity, previousIdentity },
            bindSeed,
            temporalPolicy === "bypass"
          )
        )
      : null;
  let reflectedHdr = nativeHdr;
  let reflectionDiagnostic = -1;
  let reflectionState = -1;
  if (reflectionSurface >= 0) {
    const reflectionEnvironment = graph.import_resource(
      "SSSR/environment radiance",
      { kind: "imported" },
      bind("sssr-environment", (bindings) =>
        request.kind === "scene" && request.authoredEnvironment
          ? bindings.view.environment.lights.authoredIbl.specularTexture
          : request.kind === "scene" && request.physicalEnvironment
            ? bindings.environment!.ibl.specularTexture
            : owners.surface.absentEnvironmentSpecular
      )
    );
    // One macro owns depth, both lobe histories and shared scratch. Version its
    // actual owner together; debug must read the completed state, never infer
    // ordering from pass insertion or capture an old workset in a cached graph.
    reflectionState = graph.import_resource(
      "SSSR/depth and two-lobe history",
      { kind: "imported" },
      bind("sssr-owner-history", (bindings) => bindings.reflections!)
    );
    let corrected = -1;
    const reflectionPass = graph.withStage("sssr", "SSSR", () =>
      graph.add(
        "SSSR/complete two-lobe reflection",
        bind("sssr-frame", (bindings) => ({ bindings })),
        (data, resources, context) => {
          const frame = data.bindings;
          const owner = frame.reflections!;
          const texture = (id: ResourceId): GPUTexture => {
            const value = resources.get(id) as GPUTexture & { gpu_texture?: GPUTexture };
            return value.gpu_texture ?? value;
          };
          const camera = frame.view.gpu_camera_state;
          const diagnostic =
            reflectionDiagnostic < 0 ||
            frame.reflectionDebugLobe >= (request.reflectionProfile === "base" ? 1 : 2)
              ? undefined
              : {
                  mode: sssrDiagnosticMode(request.debugView)!,
                  lobe: frame.reflectionDebugLobe,
                  buffer: resources.get(reflectionDiagnostic) as GPUBuffer
                };
          if (
            !owner.prepare({
              lobeCount: request.reflectionProfile === "base" ? 1 : 2,
              width: frame.view.width,
              height: frame.view.height,
              output: texture(corrected),
              receivers: resources.get(reflectionSurface) as GPUBuffer,
              depth: texture(result.frame.depth),
              opaqueRadiance: texture(nativeHdr),
              environment: texture(reflectionEnvironment),
              seed: texture(seed),
              response: texture(reactive),
              identity: texture(identity),
              previousIdentity: texture(previousIdentity!),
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
                      mode: sssrSignalCaptureMode(request.debugView)!,
                      lobe: frame.reflectionDebugLobe
                    }
            })
          ) {
            throw new Error("SSSR extent admission changed after frame preflight");
          }
          const command = context.encoder as GPUCommandContext;
          owner.attach(command);
          owner.encode(command.gpu_encoder);
        }
      )
    );
    for (const id of [
      reflectionSurface,
      nativeHdr,
      result.frame.depth,
      seed,
      reactive,
      identity,
      previousIdentity!,
      gpuPreviousExposure,
      gpuPriorExposure,
      reflectionEnvironment
    ]) {
      reflectionPass.read(id);
    }
    reflectionPass.read(reflectionState);
    reflectionState = reflectionPass.write(reflectionState);
    corrected = reflectionPass.create("SSSR/corrected opaque", {
      kind: "transient_texture",
      width: request.internalWidth,
      height: request.internalHeight,
      format: "rgba16float",
      domain: "internal-full",
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT
    });
    if (sssrDiagnosticMode(request.debugView) !== undefined) {
      if (!(request.reflectionProfile === "base" && request.reflectionDebugLobe === 1)) {
        reflectionDiagnostic = reflectionPass.create("SSSR/selected diagnostic", {
          kind: "transient_buffer",
          size: request.internalWidth * request.internalHeight * 4,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        });
      }
    }
    if (
      sssrSignalCaptureMode(request.debugView) !== undefined &&
      !(request.reflectionProfile === "base" && request.reflectionDebugLobe === 1)
    ) {
      reflectionCapture = reflectionPass.create("SSSR/selected signal capture", {
        kind: "transient_texture",
        width: request.internalWidth,
        height: request.internalHeight,
        format: "rgba16float",
        domain: "internal-full",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
      });
    }
    reflectedHdr = corrected;
  }
  const skyRadiance = !plan.stages.includes("physical-sky")
    ? undefined
    : graph.import_resource(
        "physical-environment-sky-radiance",
        { kind: "imported", label: "Physical Environment sky radiance" },
        bind("physical-environment-sky-radiance", (bindings) => bindings.environment!.luts.views.scattering)
      );
  const higherOrderScattering = !plan.stages.includes("physical-sky")
    ? undefined
    : graph.import_resource(
        "physical-environment-higher-order-scattering",
        { kind: "imported", label: "Physical Environment higher-order scattering" },
        bind(
          "physical-environment-higher-order-scattering",
          (bindings) => bindings.environment!.luts.views.higherOrderScattering
        )
      );
  const environmentRadiance =
    !plan.stages.includes("physical-sky") ||
    atmosphereEnvironment === undefined ||
    skyRadiance === undefined ||
    higherOrderScattering === undefined ||
    owners.sky === null
      ? reflectedHdr
      : graph.withStage("physical-sky", "sky", () =>
          owners.sky!.addToGraph(graph, {
            hdr: reflectedHdr,
            depth: result.frame.depth,
            camera: cameraBuffer,
            transmittance: atmosphereEnvironment,
            scattering: skyRadiance,
            higherOrder: higherOrderScattering,
            environment: physicalEnvironmentSun!,
            preExposure: gpuPreviousExposure
          })
        );
  const aerialRadiance =
    !plan.stages.includes("aerial") ||
    atmosphereEnvironment === undefined ||
    skyRadiance === undefined ||
    higherOrderScattering === undefined ||
    physicalEnvironmentSun === undefined ||
    owners.aerial === null
      ? environmentRadiance
      : graph.withStage("aerial", "aerial", () =>
          owners.aerial!.addToGraph(graph, {
            scene: environmentRadiance,
            depth: result.frame.depth,
            camera: cameraBuffer,
            environment: physicalEnvironmentSun,
            transmittance: atmosphereEnvironment,
            scattering: skyRadiance,
            higherOrder: higherOrderScattering,
            preExposure: gpuPreviousExposure,
            width: result.frame.domain.width,
            height: result.frame.domain.height
          })
        );
  const authoredBackgroundRadiance = !plan.stages.includes("authored-background")
    ? aerialRadiance
    : graph.withStage("authored-background", "authoredBackground", () =>
        owners.authoredBackground.addToGraph(graph, {
          hdr: aerialRadiance,
          depth: result.frame.depth,
          camera: cameraBuffer,
          preExposure: gpuPreviousExposure,
          source: graph.import_resource(
            "authored-background-radiance-mips",
            { kind: "imported", label: "Authored environment radiance mip chain" },
            bind(
              "authored-background-radiance-mips",
              (bindings) => bindings.view.environment.lights.authoredIbl.backgroundTexture
            )
          ),
          width: result.frame.domain.width,
          height: result.frame.domain.height,
          exposure: initial.authoredBackground?.exposure ?? 1,
          blur: initial.authoredBackground?.blur ?? 0
        })
      );
  const aoTemporalPreview = request.debugView === RenderDebugViewValue.AmbientOcclusionTemporal;
  let reconstructionInput = authoredBackgroundRadiance;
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
          depth: result.frame.depth,
          ambientOcclusion: directionalAo ?? null,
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
  if (temporalPolicy !== "bypass") {
    reconstructedRadiance = graph.withStage("fsr3", "Fsr3", () =>
      initial.fsr3.addToGraph(
        graph,
        {
          color: reconstructionInput,
          depth: result.frame.depth,
          motion: seed,
          reactiveMask: temporalMask!,
          validityMask: temporalMask!,
          preExposure: reconstructionExposure,
          priorExposure: reconstructionPriorExposure,
          width: result.frame.domain.width,
          height: result.frame.domain.height,
          outputWidth: request.outputWidth,
          outputHeight: request.outputHeight
        },
        (name, resolve) => bind(`fsr3/${name}`, (bindings) => resolve(bindings.fsr3))
      )
    );
  }
  const radiometry = graph.withStage("radiometry", "radiometry", () =>
    owners.radiometry.addToGraph(
      graph,
      {
        scene: aoTemporalPreview ? authoredBackgroundRadiance : reconstructedRadiance,
        width: aoTemporalPreview ? request.internalWidth : request.outputWidth,
        height: aoTemporalPreview ? request.internalHeight : request.outputHeight,
        previousExposure: gpuPreviousExposure,
        priorExposure: gpuPriorExposure
      },
      bindRadiometry
    )
  );
  const bloom = graph.withStage("bloom", "bloom", () =>
    owners.bloom.addToGraph(graph, {
      scene: reconstructedRadiance,
      preExposure: gpuPreviousExposure,
      width: request.outputWidth,
      height: request.outputHeight,
      enabled: request.bloomEnabled && !aoTemporalPreview
    })
  );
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
            reflectionSurface < 0 ? null : data.bindings.reflections,
            reflectionDiagnostic < 0 ? undefined : (resources.get(reflectionDiagnostic) as GPUBuffer)
          )
      )
    );
    debug.read(reflectedHdr);
    if (reflectionSurface >= 0) debug.read(reflectionSurface);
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
              packedVisibility: result.debugResolve,
              depth: result.frame.depth,
              ambientOcclusion: directionalAo ?? null,
              aoIntermediates: aoProducts,
              velocity: seed,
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
  graph.withStage("present", "present", () =>
    owners.present.addToGraph(
      graph,
      debugColor ?? bloom,
      swapchain,
      radiometry.adaptedExposure,
      gpuPreviousExposure,
      request.outputWidth,
      request.outputHeight,
      debugColor !== null,
      initial.displayToneMapping ?? "engine"
    )
  );
  return graph.compile();
}

/** Visibility and HZB own the first semantic edges, including optional late recheck. */
function lowerVisibility(
  plan: FrameProgram,
  graph: FrameGraph,
  bind: SceneBind,
  owners: FrameProgramOwners
): {
  result: PackedVisibilityOutputs;
  cameraBuffer: ResourceId;
  builtHzb: ResourceId | undefined;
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
      const queue = bindings.job.prepared.workSet.meshletWorkCandidate;
      if (!queue) throw new Error("Visibility did not prepare MeshletWork");
      return queue.queue;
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
    bind("frame-instances", (bindings) => bindings.job.prepared.workSet.frameInstances.records)
  );
  const frameGeometry = graph.import_resource(
    "frame-geometry",
    { kind: "imported", label: "GPU-selected shared frame geometry" },
    bind("frame-geometry", (bindings) => bindings.job.prepared.workSet.frameGeometry.buffer)
  );
  let result = graph.withStage("visibility", "visibility", () =>
    owners.visibility.addToGraph(
      graph,
      bind("visibility-job", (bindings) => bindings.job),
      {
        camera: cameraBuffer,
        counters,
        meshletWorkRecords: work,
        frameInstances,
        frameGeometry,
        previousHzb,
        depth
      }
    )
  );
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
          sourceFrame: result.frame
        }
      )
    );
    const finalHzb = graph.withStage("hzb", "HZB", () =>
      graph.add(
        "Visibility/final HZB",
        bind("hzb-final", (bindings) => ({ hzb: bindings.hzb, depth: bindings.depth })),
        (data, _resources, context) =>
          data.hzb.build((context.encoder as GPUCommandContext).gpu_encoder, data.depth)
      )
    );
    finalHzb.read(result.frame.depth);
    builtHzb = finalHzb.write(builtHzb);
    finalHzb.make_side_effect();
  }
  return { result, cameraBuffer, builtHzb };
}

/** Step two installs the final HDR/Temporal/Presentation chain after Appearance data consumers are complete. */
