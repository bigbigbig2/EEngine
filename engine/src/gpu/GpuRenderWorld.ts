import type { AmbientOcclusionConsumer } from "../render/ao/AmbientOcclusionSettings.js";
import type { VsmFilterMode } from "./GpuVsmFilterAbi.js";
import type { SssrProfile } from "../render/reflections/SssrAbi.js";
import { DEFAULT_INSTANCE_SHADOW_FLAGS } from "../core/InstanceShadowSemantics.js";
import { validateGeometryProductSceneWorkLimits } from "../assets/geometry-product/GeometryProductWorkload.js";
import { GPU_COUNTER_BYTE_SIZE } from "../debug/GpuFrameCounters.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { isMaterialWindAnimated, type StandardMaterial } from "../material/StandardMaterial.js";
import { DrawSide } from "../material/enums.js";
import { materialCoverageMode } from "../material/CanonicalMaterial.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK,
  encodeInstanceShadingBinId,
  packGpuWindParams,
} from "./GpuInstanceAbi.js";
import type { ActiveShadingSummary } from "./GpuShadingPublication.js";
import {
  deriveGpuShadingIdentity,
  shadingGeometryProfileKey,
  GPU_SHADING_DEPENDENCY,
  GPU_SHADING_DEPENDENCY_COUNT,
  ShadingIdentityPublicationError,
  type GpuShadingGeometryProfile,
  type GpuShadingMaterialProfile,
} from "./GpuShadingProgramAbi.js";
import type { Scene } from "../scene/Scene.js";
import type { Mesh } from "../scene/Mesh.js";
import type { GraphicsContext } from "./GraphicsContext.js";
import {
  composeGpuPackedMaterialBindings,
  type GpuPackedMaterialBindings,
} from "./GpuPackedMaterialBindings.js";
import type { GpuAssetBindings } from "./GpuAssetStore.js";
import type { GpuMaterialAssociationSource, GpuMaterialStageHandle } from "./GpuMaterialStore.js";
import type {
  GpuSceneBindings,
  InstancePatchBatch,
  InstancePatchResult,
  InstanceSetHandle,
  InstanceSource,
  InstanceStaticPatch,
  InstanceVisibilityPatch,
  InstanceTransformPatch,
} from "./GpuScene.js";
import type { ResourceHandle as AccountingResourceHandle } from "./ResourceAccounting.js";
import type { GeometryProductGpuBindingsV1 } from "./VirtualGeometryResidency.js";
import { residentSamplingProfile } from "./PhysicalSamplingProfile.js";
import {
  packVsmSwOmmTable,
  type SparseOpacityMicromapN3
} from "../geometry/SparseOpacityMicromap.js";
import { GpuNativeMaterialScene, type NativeSceneMaterialSource } from "./GpuNativeMaterialScene.js";
import { activeGeometryBankCount } from "./GeometryProductBytePool.js";
import type { CompiledAppearanceGraph } from "../material/AppearanceGraphCompiler.js";
import type { TextureSurfacePublication } from "./TextureSurfacePublication.js";
import type { Texture } from "../texture/Texture.js";
import {
  geometrySceneDelta,
  publishGeometryInstanceDelta,
  type GeometrySceneDelta,
} from "./GeometrySceneDelta.js";

declare const GPU_RENDER_WORLD_HANDLE_BRAND: unique symbol;

export interface GpuRenderWorldHandle {
  readonly [GPU_RENDER_WORLD_HANDLE_BRAND]: true;
}

/** CPU scene truth for a Product-backed virtual geometry scene. */
export interface VirtualGeometryGeometryProfile {
  readonly hasAuthoredVertexColor: boolean;
  readonly hasUv0: boolean;
  readonly hasUv1: boolean;
  readonly hasUv2: boolean;
  readonly hasNormal: boolean;
  readonly hasTangent: boolean;
}

export interface VirtualGeometrySceneSource {
  /** Optional CPU Scene identity for explicit transform/material patching. */
  readonly meshes?: readonly Mesh[];
  readonly materials: readonly StandardMaterial[];
  readonly geometryProfiles: readonly Readonly<VirtualGeometryGeometryProfile>[];
  /** Appearance profile identity is independent of recyclable GPU asset references. */
  readonly geometryProfileIndices?: Uint32Array;
  readonly assetCount: number;
  readonly hierarchyMaxDepth: number;
  readonly hierarchyTraversalCapacity: number;
  readonly hierarchyVisibleClusterCapacity: number;
  readonly hierarchyRasterWorkCapacity: number;
  readonly hierarchyRootWorkCapacity?: number;
  readonly count: number;
  readonly geometryIndices: Uint32Array;
  /** Optional per-instance identity for a scene assembled from many Products. */
  readonly productTableSlots?: Uint32Array;
  readonly productGenerations?: Uint32Array;
  readonly materialIndices: Uint32Array;
  readonly currentTransforms: Float32Array;
  readonly previousTransforms?: Float32Array;
  readonly deformationRevisions?: Uint32Array;
  readonly deformationMotionValid?: Uint8Array;
  readonly boundsSpheres: Float32Array;
  readonly boundsMin?: Float32Array;
  readonly boundsMax?: Float32Array;
  readonly flags?: Uint32Array;
  readonly debugIds?: Uint32Array;
  /** Optional geometry_record_index -> OctahedralImpostorAtlas layer mapping. */
  readonly impostorLayers?: ReadonlyMap<number, number>;
  /** Optional per-instance N=3 SW-OMM table for VirtualGeometry InstanceSet primitives. */
  readonly instanceOmms?: readonly (SparseOpacityMicromapN3 | undefined)[];
  /** Set by `ScenePublication` when `instanceOmms` already went through strict triangle/generation gating. */
  readonly validatedInstanceOmms?: boolean;
  /** Number of candidate OMMs rejected by `ScenePublication` due to mapping/generation/material mismatch. */
  readonly rejectedOmmCount?: number;
}

export interface PackedSceneMaterialPatch {
  readonly indices: Uint32Array;
  /** Indices into the Packed Scene material dictionary, never GPU slots or material.id. */
  readonly materialIndices: Uint32Array;
}

export interface PackedScenePatchBatch {
  readonly frameId: number;
  readonly staticInstances?: InstanceStaticPatch;
  readonly transforms?: InstanceTransformPatch;
  readonly materials?: PackedSceneMaterialPatch;
  readonly visibility?: InstanceVisibilityPatch;
}

export interface GpuRenderWorldEvidence {
  readonly schemaVersion: 3;
  readonly sceneCount: number;
  readonly instanceCount: number;
  readonly hierarchyTraversalCapacity: number;
  readonly hierarchyVisibleClusterCapacity: number;
  readonly hierarchyRasterWorkCapacity: number;
  readonly flatWorkBytes: 0;
  readonly privateSubmitCount: 0;
}

export const GPU_RENDER_WORLD_SHADING_PUBLICATION_SCHEMA_VERSION = 1;

/**
 * Device-independent scene truth consumed by the renderer-side sparse-shading
 * revision owner. Extent, output dependencies and capability specialization
 * are deliberately absent because they are render-context state.
 */
export interface GpuRenderWorldShadingPublication {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly materialGeneration: number;
  readonly textureGeneration: number;
  readonly materialPublicationRevision: number;
  readonly summary: Readonly<ActiveShadingSummary>;
}

export interface GpuRenderWorldRuntime {
  readonly handle: GpuRenderWorldHandle;
  readonly scene: Scene;
  readonly instanceHandle: InstanceSetHandle;
  readonly materials: readonly StandardMaterial[];
  /** Frozen association-record population addressable by opaque shading. */
  readonly opaqueMaterialCount: number;
  readonly materialPublication: GpuMaterialStageHandle;
  /** material-major [materialIndex * 64 + ShadingBinId] GPU association slots. */
  readonly materialBinSlots: Readonly<Uint32Array>;
  readonly materialDictionaryCount: number;
  readonly materialGeneration: number;
  readonly textureGeneration: number;
  readonly materialPublicationRevision: number;
  readonly materialResources: GpuPackedMaterialBindings;
  readonly appearancePrograms: readonly CompiledAppearanceGraph[];
  /** Prepared before the world publication transaction submits. */
  readonly nativeMaterials: GpuNativeMaterialScene | null;
  readonly activeSlots: GPUBuffer;
  readonly instanceCount: number;
  /** Number of resident instances whose current material class is BLEND. */
  readonly transparentInstanceCount: number;
  /** Number of resident BLEND instances requesting on-demand Layered OIT (`transparency_order === "oit"`). */
  readonly oitInstanceCount: number;
  /** Number of resident BLEND instances routed to Post-TSR Separate Translucency (`transparency_order === "separate"`). */
  readonly separateTranslucencyCount: number;
  /** Number of resident instances routed to Card I/M6 Solid Glass Dual-Interface Refraction (`transmission_factor > 0`). */
  readonly refractiveInstanceCount: number;
  /** True when at least one published instance maps to a baked Octahedral Impostor layer. */
  readonly hasImpostors: boolean;
  /** Incremental possible-bin truth; it never contains per-view visible counts. */
  readonly activeShadingSummary: Readonly<ActiveShadingSummary>;
  /** Atomic CPU scene publication used to derive one immutable GPU revision. */
  readonly shadingPublication: Readonly<GpuRenderWorldShadingPublication>;
  readonly hierarchyTraversalCapacity: number;
  readonly hierarchyVisibleClusterCapacity: number;
  readonly hierarchyRasterWorkCapacity: number;
  readonly hierarchyRootWorkCapacity?: number;
  /** Zero-based deepest reachable Cluster depth. */
  readonly hierarchyMaxDepth: number;
  readonly counterSink: GPUBuffer;
  /** Active Product bindings consumed by the unified visibility path. */
  readonly virtualGeometry: GeometryProductGpuBindingsV1 | null;
  /** Card H2 SW-OMM: packed per-physical-instance-slot N=3 table for `VsmGeometryRaster` (`null` / `0 B` when absent). */
  readonly swOmmTable: Uint32Array<ArrayBuffer> | null;
  /** Per-physical-instance-slot N=3 SW-OMM map remapped by GiRenderer to compacted CWBVH-8 ordinals (`null` when absent). */
  readonly swOmmBySlot: ReadonlyMap<number, SparseOpacityMicromapN3> | null;
}

interface PendingPatch {
  readonly batch: PackedScenePatchBatch;
}

interface PackedSceneClassificationState {
  readonly materialIndices: Uint32Array;
  readonly geometryIndices: Uint32Array;
  readonly active: Uint8Array;
  readonly binIds: Uint8Array;
  readonly coated: Uint8Array;
  readonly dependencyMasks: Uint16Array;
  readonly binRefCounts: Uint32Array;
  readonly standardSetRefCounts: Uint32Array;
  readonly coatedSetRefCounts: Uint32Array;
  readonly dependencyRefCounts: Uint32Array;
  readonly materialBindingSetIds: readonly number[];
  readonly geometryProfiles: readonly Readonly<GpuShadingGeometryProfile>[];
  transparentInstanceCount: number;
  oitInstanceCount: number;
  separateTranslucencyCount: number;
  refractiveInstanceCount: number;
  opaqueLitReceiverCount: number;
  opaqueUnlitReceiverCount: number;
  transparentLitReceiverCount: number;
  revision: number;
  summary: Readonly<ActiveShadingSummary>;
  publication: Readonly<GpuRenderWorldShadingPublication> | null;
}

interface PackedSceneMaterialAssociationPlan {
  readonly sources: readonly GpuMaterialAssociationSource[];
  /** material-major indices into sources; 0xffffffff denotes an invalid association. */
  readonly sourceIndexByMaterialBin: Uint32Array;
}

interface NativePreparation {
  readonly command: GPUCommandContext;
  readonly sources: readonly NativeSceneMaterialSource[];
  readonly bindingSets: () => readonly import("./TextureResidency.js").TextureBindingSet[];
  readonly mipRanges: ReadonlyMap<Texture, readonly [number, number]>;
  readonly texturePublications: ReadonlyMap<Texture, TextureSurfacePublication>;
  publication: GpuNativeMaterialScene | null;
  ready: Promise<void> | null;
  profile?: string;
}

const INVALID_MATERIAL_ASSOCIATION = 0xffffffff;

/**
 * Associates a CPU Scene's lights/environment with one compact Geometry +
 * Instance domain. Shared content residency is owned by GpuModelResidency;
 * physical instances by GpuScene and frame-local work by ViewGeometryExecution.
 */
export class GpuRenderWorld {
  private readonly accountedCounterSinks = new Map<GPUBuffer, AccountingResourceHandle>();
  private readonly counterSinks = new Set<GPUBuffer>();
  private readonly byScene = new Map<Scene, GpuRenderWorldRuntime>();
  private readonly pendingPatches = new Map<Scene, PendingPatch>();
  private readonly releasingScenes = new Set<Scene>();
  private readonly classificationByScene = new Map<Scene, PackedSceneClassificationState>();
  private readonly releasingCommands = new Map<Scene, GPUCommandContext>();
  private readonly stagedRuntimes = new WeakMap<GpuRenderWorldHandle, GpuRenderWorldRuntime>();
  private readonly nativeMaterialOwners = new Set<GpuNativeMaterialScene>();
  private readonly appearanceCaptures = new WeakMap<GpuRenderWorldRuntime, AppearanceCapture>();
  private readonly publicationSources = new WeakMap<GpuRenderWorldRuntime, VirtualGeometrySceneSource>();
  private readonly instanceColumnsByScene = new Map<
    Scene,
    { handles: Uint32Array; flags: Uint32Array; windParams: Uint32Array }
  >();
  private readonly nativePreparation = new Map<GpuRenderWorldHandle, NativePreparation>();
  private readonly nativeDescriptions = new WeakMap<
    GpuRenderWorldRuntime,
    Omit<NativePreparation, "command">
  >();

  constructor(private readonly graphics: GraphicsContext) {}

  /** One canonical world structure, retaining surviving instance lifetimes. */
  stagePublication(
    scene: Scene,
    source: VirtualGeometrySceneSource,
    productBindings: GeometryProductGpuBindingsV1 | (() => GeometryProductGpuBindingsV1),
    retained: Int32Array,
    frameId: number | (() => number),
    command: GPUCommandContext,
    replaceBootstrap = false,
  ): GpuRenderWorldHandle {
    const prior = this.byScene.get(scene);
    // The structural producer captured current authoring fields. A retry left
    // by an aborted old-world patch must not mutate GpuScene while this candidate
    // owns its columns. Restore only on abort, preserving a newer queued edit.
    const supersededPatch = this.pendingPatches.get(scene);
    if (supersededPatch) {
      this.pendingPatches.delete(scene);
      command.observeSubmission({
        submitted: () => {},
        aborted: () => {
          if (!this.pendingPatches.has(scene)) this.pendingPatches.set(scene, supersededPatch);
        },
        failed: () => {},
      });
    }
    const previousWorld = prior ? { runtime: prior, retained, frameId } : undefined;
    if (
      this.byScene.has(scene) &&
      this.releasingCommands.get(scene) !== command &&
      previousWorld?.runtime !== this.byScene.get(scene)
    ) {
      throw new Error("Scene already has a GPU Render World registration");
    }
    const delta = geometrySceneDelta(source);
    const trustedDelta = prior && delta?.previous === this.publicationSources.get(prior) ? delta : undefined;
    const validateRows = trustedDelta?.edits.map((edit) => edit.index);
    validateVirtualSource(source, undefined, validateRows);
    if (source.impostorLayers !== undefined && source.impostorLayers.size > 0) {
      this.graphics.impostorAtlas.syncGeometryLayerMapping(source.assetCount, source.impostorLayers, command);
    }
    const maximumBinding = Math.min(
      this.graphics.device.limits.maxStorageBufferBindingSize,
      this.graphics.device.limits.maxBufferSize,
    );
    const physicalWork = {
      ...source,
      hierarchyTraversalCapacity: Math.min(
        source.hierarchyTraversalCapacity,
        262144,
        Math.floor((maximumBinding - 32) / 8),
      ),
      hierarchyVisibleClusterCapacity: Math.min(
        source.hierarchyVisibleClusterCapacity,
        262144,
        Math.floor((maximumBinding - 32) / 20),
      ),
    };
    validateGeometryProductSceneWorkLimits(physicalWork, source.count, this.graphics.device.limits);
    const hierarchyCapacity = {
      maxHierarchyDepth: source.hierarchyMaxDepth,
      traversalWorkCapacity: physicalWork.hierarchyTraversalCapacity,
      visibleClusterCapacity: physicalWork.hierarchyVisibleClusterCapacity,
      rasterWorkCapacity: source.hierarchyRasterWorkCapacity,
    };
    const appearanceCapture = trustedDelta?.appearanceUnchanged
      ? this.appearanceCaptures.get(prior!)!
      : captureAppearance(source);
    const previousAppearance = prior && this.nativeDescriptions.get(prior);
    const reuseAppearance =
      !replaceBootstrap &&
      prior !== undefined &&
      prior.nativeMaterials !== null &&
      previousAppearance !== undefined &&
      sameAppearance(this.appearanceCaptures.get(prior), appearanceCapture);
    const incremental = reuseAppearance && trustedDelta !== undefined;
    const textureStage = reuseAppearance
      ? undefined
      : this.graphics.texture_residency.stage(source.materials, command);
    const classification = incremental
      ? reconcilePackedSceneClassificationState(
          source,
          this.classificationByScene.get(scene)!,
          trustedDelta!,
          command,
        )
      : createPackedSceneClassificationState(
          source,
          reuseAppearance
            ? this.classificationByScene.get(scene)!.materialBindingSetIds
            : source.materials.map((material) => textureStage!.materialBindingSetIds.get(material)!),
          source.geometryProfiles,
        );
    classification.revision = Math.max(
      nextRevision(scene.changeRevision),
      nextRevision(this.byScene.get(scene)?.shadingPublication.revision ?? 0),
    );
    classification.summary = freezeActiveShadingSummary(classification);
    const associationPlan = reuseAppearance
      ? undefined
      : createPackedSceneMaterialAssociationPlan(
          source.materials,
          classification.geometryProfiles,
          classification.materialBindingSetIds,
        );
    const materialStage = reuseAppearance
      ? undefined
      : this.graphics.material_store.stage(
          associationPlan!.sources,
          textureStage!.materialTextureRoutingRefs,
          command,
          textureStage!.textureMipRanges,
          textureStage!.surfacePublications,
        );
    classification.publication = freezeRenderWorldShadingPublication(
      classification,
      materialStage?.materialGeneration ?? prior!.materialGeneration,
      materialStage?.textureGeneration ?? prior!.textureGeneration,
      materialStage?.publicationRevision ?? prior!.materialPublicationRevision,
    );
    const materialBinSlots = reuseAppearance
      ? prior!.materialBinSlots
      : mapMaterialAssociationSlots(associationPlan!, materialStage!.associationSlots);
    let instanceColumns = this.instanceColumnsByScene.get(scene);
    if (!instanceColumns || instanceColumns.handles.length < source.count) {
      const capacity = Math.max(source.count, 64, Math.ceil((instanceColumns?.handles.length ?? 0) * 1.5));
      instanceColumns = {
        handles: new Uint32Array(capacity),
        flags: new Uint32Array(capacity),
        windParams: new Uint32Array(capacity),
      };
      this.instanceColumnsByScene.set(scene, instanceColumns);
    }
    // These are encoding scratch, not committed CPU truth. Unchanged records
    // are retained by GpuScene; only changed rows consume these columns.
    const materialHandles = instanceColumns.handles.subarray(0, source.count);
    const normalizedFlags = instanceColumns.flags.subarray(0, source.count);
    const windParams = instanceColumns.windParams.subarray(0, source.count);
    for (let ordinal = 0; ordinal < (incremental ? trustedDelta!.changed.length : source.count); ordinal++) {
      const index = incremental ? trustedDelta!.changed[ordinal]! : ordinal;
      materialHandles[index] = materialAssociationSlot(
        materialBinSlots,
        source.materials.length,
        source.materialIndices[index]!,
        classification.binIds[index]!,
      );
      const material = source.materials[source.materialIndices[index]!]!;
      normalizedFlags[index] = materialClassificationFlags(
        material,
        classification.binIds[index]!,
        source.flags?.[index] ?? DEFAULT_INSTANCE_SHADOW_FLAGS,
      );
      windParams[index] = packMaterialWindParams(material);
    }
    const instanceSource: InstanceSource = {
      count: source.count,
      motionFrameId: typeof frameId === "function" ? frameId() : frameId,
      geometryHandles: [],
      geometryIndices: source.geometryIndices,
      materialHandles,
      currentTransforms: source.currentTransforms,
      previousTransforms: source.previousTransforms,
      deformationRevisions: source.deformationRevisions,
      deformationMotionValid: prior ? source.deformationMotionValid : new Uint8Array(source.count),
      boundsSpheres: source.boundsSpheres,
      boundsMin: source.boundsMin,
      boundsMax: source.boundsMax,
      windParams,
      flags: normalizedFlags,
      debugIds: source.debugIds,
    };
    let instanceHandle: InstanceSetHandle | undefined;
    let activeSlots: GPUBuffer | undefined;
    let swOmmTable: Uint32Array<ArrayBuffer> | null = null;
    let swOmmBySlot: ReadonlyMap<number, SparseOpacityMicromapN3> | null = null;
    let counterSink: GPUBuffer | undefined;
    let bindings: GeometryProductGpuBindingsV1 | undefined;
    const prepareInstances = () => {
      if (instanceHandle !== undefined) return;
      const publicationFrame = typeof frameId === "function" ? frameId() : frameId;
      bindings = typeof productBindings === "function" ? productBindings() : productBindings;
      validateVirtualSource(source, bindings, validateRows);
      const boundSource: InstanceSource = {
        ...instanceSource,
        motionFrameId: publicationFrame,
        virtualGeometry: {
          productTableSlot: bindings.productTableSlot,
          productGeneration: bindings.productGeneration,
          assetCount: source.assetCount,
          productTableSlots: source.productTableSlots,
          productGenerations: source.productGenerations,
        },
      };
      if (previousWorld && incremental) {
        publishGeometryInstanceDelta(boundSource, {
          world: previousWorld.runtime.instanceHandle,
          changed: delta!.changed,
          edits: delta!.edits,
          removed: delta!.removed,
        });
      }
      if (previousWorld === undefined) {
        instanceHandle = this.graphics.gpu_scene.instantiate(boundSource, command);
        const dom = this.graphics.gpu_scene.domain(instanceHandle);
        activeSlots = dom.activeSlots;
        const slotOmms = new Map<number, SparseOpacityMicromapN3>();
        for (let i = 0; i < source.count; i++) {
          const mat = source.materials[source.materialIndices[i]!]!;
          const omm = source.validatedInstanceOmms
            ? source.instanceOmms?.[i]
            : (source.instanceOmms?.[i] ?? source.meshes?.[i]?.geometry?.opacityMicromap ?? mat.opacity_micromap);
          if (omm !== undefined && omm.packedWords.length > 0) {
            slotOmms.set(dom.physicalSlots[i]!, omm);
          }
        }
        swOmmTable = packVsmSwOmmTable(slotOmms);
        swOmmBySlot = slotOmms.size > 0 ? slotOmms : null;
        counterSink = this.createCounterSink({
          label: "GpuRenderWorld/disabled-counter-sink",
          size: GPU_COUNTER_BYTE_SIZE,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
      } else {
        instanceHandle = previousWorld.runtime.instanceHandle;
        counterSink = previousWorld.runtime.counterSink;
        this.graphics.gpu_scene.reconcile(
          instanceHandle,
          boundSource,
          previousWorld.retained,
          publicationFrame,
          command,
        );
        const dom = this.graphics.gpu_scene.domain(instanceHandle);
        activeSlots = dom.activeSlots;
        const slotOmms = new Map<number, SparseOpacityMicromapN3>();
        for (let i = 0; i < source.count; i++) {
          const mat = source.materials[source.materialIndices[i]!]!;
          const omm = source.validatedInstanceOmms
            ? source.instanceOmms?.[i]
            : (source.instanceOmms?.[i] ?? source.meshes?.[i]?.geometry?.opacityMicromap ?? mat.opacity_micromap);
          if (omm !== undefined && omm.packedWords.length > 0) {
            slotOmms.set(dom.physicalSlots[i]!, omm);
          }
        }
        swOmmTable = packVsmSwOmmTable(slotOmms);
        swOmmBySlot = slotOmms.size > 0 ? slotOmms : null;
        if (!reuseAppearance) {
          this.graphics.material_store.release(previousWorld.runtime.materialPublication, command);
          this.graphics.texture_residency.release(previousWorld.runtime.materials, command);
        }
        if (!reuseAppearance || previousWorld.runtime.nativeMaterials !== appearance.publication) {
          previousWorld.runtime.nativeMaterials?.release(command);
        }
      }
    };
    command.onBeforeFinish.addOne(prepareInstances);
    const handle = Object.freeze({}) as GpuRenderWorldHandle;
    let uploaded = false;
    const meshOmmByMat = new Map<StandardMaterial, SparseOpacityMicromapN3>();
    if (source.meshes !== undefined) {
      for (let i = 0; i < source.meshes.length; i++) {
        const mesh = source.meshes[i]!;
        const omm = mesh.geometry?.opacityMicromap;
        const mat = source.materials[source.materialIndices[i]!];
        if (omm !== undefined && omm.packedWords.length > 0 && mat !== undefined && !meshOmmByMat.has(mat)) {
          meshOmmByMat.set(mat, omm);
        }
      }
    }
    const appearance: NativePreparation = {
      bindingSets: reuseAppearance
        ? previousAppearance!.bindingSets
        : () =>
            uploaded
              ? this.graphics.texture_residency.bindings().bindingSets
              : textureStage!.bindings.bindingSets,
      command,
      sources: reuseAppearance
        ? previousAppearance!.sources
        : Object.freeze(
            (associationPlan?.sources ?? []).map((association, index) => {
              const omm = association.material.opacity_micromap ?? meshOmmByMat.get(association.material);
              return Object.freeze({
                materialSlot: materialStage!.associationSlots[index]!,
                material: association.material,
                textureBindingSetId: association.textureBindingSetId,
                graph: materialStage!.appearancePrograms[index]!,
                textureRefs: textureStage!.materialTextureRoutingRefs.get(association.material)!,
                ...(omm !== undefined ? { opacityMicromap: omm } : {}),
              });
            }),
          ),
      mipRanges: textureStage?.textureMipRanges ?? previousAppearance!.mipRanges,
      texturePublications: textureStage?.surfacePublications ?? previousAppearance!.texturePublications,
      publication: reuseAppearance ? prior!.nativeMaterials : null,
      ready: reuseAppearance ? prior!.nativeMaterials!.ready : null,
      profile: reuseAppearance ? previousAppearance!.profile : undefined,
    };
    this.nativePreparation.set(handle, appearance);
    if (typeof productBindings !== "function") prepareInstances();
    const runtime: GpuRenderWorldRuntime = Object.freeze({
      handle,
      scene,
      get instanceHandle() {
        if (!instanceHandle) throw new Error("World candidate instances are not ready");
        return instanceHandle;
      },
      materials: textureStage?.materials ?? prior!.materials,
      opaqueMaterialCount: reuseAppearance
        ? prior!.opaqueMaterialCount
        : associationPlan!.sources.filter(
            (association) => materialCoverageMode(association.material) !== "transparent",
          ).length,
      materialPublication: materialStage?.handle ?? prior!.materialPublication,
      materialBinSlots,
      materialDictionaryCount: source.materials.length,
      materialGeneration: materialStage?.materialGeneration ?? prior!.materialGeneration,
      textureGeneration: materialStage?.textureGeneration ?? prior!.textureGeneration,
      materialPublicationRevision: materialStage?.publicationRevision ?? prior!.materialPublicationRevision,
      appearancePrograms: materialStage?.appearancePrograms ?? prior!.appearancePrograms,
      get nativeMaterials() {
        return appearance.publication;
      },
      materialResources: reuseAppearance
        ? prior!.materialResources
        : composeGpuPackedMaterialBindings(materialStage!.bindings, textureStage!.bindings),
      get activeSlots() {
        if (!activeSlots) throw new Error("World candidate instances are not ready");
        return activeSlots;
      },
      instanceCount: source.count,
      get transparentInstanceCount() {
        return classification.transparentInstanceCount;
      },
      get oitInstanceCount() {
        return classification.oitInstanceCount;
      },
      get separateTranslucencyCount() {
        return classification.separateTranslucencyCount;
      },
      get refractiveInstanceCount() {
        return classification.refractiveInstanceCount;
      },
      hasImpostors: (source.impostorLayers?.size ?? 0) > 0,
      get activeShadingSummary() {
        return requireShadingPublication(classification).summary;
      },
      get shadingPublication() {
        return requireShadingPublication(classification);
      },
      hierarchyTraversalCapacity: hierarchyCapacity.traversalWorkCapacity,
      hierarchyVisibleClusterCapacity: hierarchyCapacity.visibleClusterCapacity,
      hierarchyRasterWorkCapacity: hierarchyCapacity.rasterWorkCapacity,
      hierarchyRootWorkCapacity: source.hierarchyRootWorkCapacity ?? source.hierarchyRasterWorkCapacity,
      hierarchyMaxDepth: hierarchyCapacity.maxHierarchyDepth,
      get counterSink() {
        if (!counterSink) throw new Error("World candidate instances are not ready");
        return counterSink;
      },
      get virtualGeometry() {
        if (!bindings) throw new Error("World candidate geometry is not ready");
        return bindings;
      },
      get swOmmTable() {
        return swOmmTable;
      },
      get swOmmBySlot() {
        return swOmmBySlot;
      },
    });
    this.publicationSources.set(runtime, source);
    this.appearanceCaptures.set(runtime, appearanceCapture);
    this.stagedRuntimes.set(handle, runtime);
    command.observeSubmission({
      submitted: () => {
        this.stagedRuntimes.delete(handle);
        this.nativePreparation.delete(handle);
        uploaded = true;
        this.nativeDescriptions.set(runtime, {
          sources: appearance.sources,
          bindingSets: appearance.bindingSets,
          mipRanges: appearance.mipRanges,
          texturePublications: appearance.texturePublications,
          publication: appearance.publication,
          ready: appearance.ready,
          profile: appearance.profile,
        });
        this.byScene.set(scene, runtime);
        this.classificationByScene.set(scene, classification);
      },
      aborted: () => {
        this.stagedRuntimes.delete(handle);
        this.nativePreparation.delete(handle);
        if (previousWorld === undefined && counterSink) this.destroyCounterSink(counterSink);
      },
      failed: () => {},
    });
    return handle;
  }

  /** Candidate is only visible to the submitting owner, never to frame lookup. */
  previewStagedRuntime(handle: GpuRenderWorldHandle): GpuRenderWorldRuntime {
    const runtime = this.stagedRuntimes.get(handle);
    if (!runtime) throw new Error("GPU Render World handle has no staged runtime");
    return runtime;
  }

  /** All world publication paths await this before command.finish(). */
  async prepareNativeMaterials(
    handle: GpuRenderWorldHandle,
    command: GPUCommandContext,
    physicalSun: boolean,
    reflectionProfile: SssrProfile,
    imageBatch: (
      record: (
        command: import("./ImageTextureTranscoder.js").ImageRecordCommand,
      ) => "recorded" | "needs-drain" | void,
    ) => Promise<void>,
    globalIllumination = false,
    localLights = true,
    vsmFilter: VsmFilterMode = "stable-pcf",
    ambientOcclusion: AmbientOcclusionConsumer = "scalar",
    clouds = false,
    bootstrapFirstFrame = false,
    fog = false,
  ): Promise<void> {
    const preparation = this.nativePreparation.get(handle);
    if (preparation === undefined || preparation.command !== command || command.closed) {
      throw new Error("Appearance preparation requires its staged Scene transaction");
    }
    const profile = JSON.stringify([
      physicalSun,
      reflectionProfile,
      globalIllumination,
      localLights,
      vsmFilter,
      ambientOcclusion,
      clouds,
      fog,
    ]);
    if (preparation.profile === profile && preparation.ready !== null) {
      await preparation.ready;
      return;
    }
    if (preparation.profile !== profile) {
      preparation.ready = null;
      preparation.publication = null;
      preparation.profile = profile;
    }
    if (preparation.ready === null) {
      const staged = this.stagedRuntimes.get(handle)!;
      const previous = this.byScene.get(staged.scene)?.nativeMaterials ?? undefined;
      preparation.publication = new GpuNativeMaterialScene(
        this.graphics,
        preparation.sources,
        preparation.bindingSets,
        preparation.mipRanges,
        preparation.texturePublications,
        command,
        physicalSun,
        reflectionProfile,
        localLights,
        vsmFilter,
        ambientOcclusion,
        clouds,
        previous,
        bootstrapFirstFrame && previous === undefined,
        fog,
        activeGeometryBankCount(this.graphics.device)
      );
      const publication = preparation.publication;
      this.nativeMaterialOwners.add(publication);
      publication.onDestroyed(() => this.nativeMaterialOwners.delete(publication));
      preparation.ready = preparation.publication.ready;
    }
    const runtime = this.stagedRuntimes.get(handle);
    if (!runtime) throw new Error("Scene pipeline preparation requires its staged runtime");
    const results = await Promise.allSettled([
      this.graphics.texture_residency.uploadImages(runtime.materials, command, imageBatch),
      preparation.ready,
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  runtime(scene: Scene): GpuRenderWorldRuntime | null {
    return this.byScene.get(scene) ?? null;
  }

  /** Cold diagnostic lookup: maps a scene to its published CPU geometry/material source. */
  publicationSource(scene: Scene): VirtualGeometrySceneSource | null {
    const runtime = this.byScene.get(scene);
    return runtime ? (this.publicationSources.get(runtime) ?? null) : null;
  }

  /** Cold diagnostic access to all resident native material scenes for dev shader hot-swap. */
  activeNativeMaterialScenes(): GpuNativeMaterialScene[] {
    const scenes: GpuNativeMaterialScene[] = [];
    for (const runtime of this.byScene.values()) {
      if (runtime.nativeMaterials !== null) {
        scenes.push(runtime.nativeMaterials);
      }
    }
    return scenes;
  }

  transparentInstanceCount(scene: Scene): number {
    return this.byScene.get(scene)?.transparentInstanceCount ?? 0;
  }

  oitInstanceCount(scene: Scene): number {
    return this.byScene.get(scene)?.oitInstanceCount ?? 0;
  }

  separateTranslucencyCount(scene: Scene): number {
    return this.byScene.get(scene)?.separateTranslucencyCount ?? 0;
  }

  refractiveInstanceCount(scene: Scene): number {
    return this.byScene.get(scene)?.refractiveInstanceCount ?? 0;
  }

  /**
   * Detaches one render-world runtime and releases its Instance set in the caller's
   * transaction. Content leases retire separately after all raster/query fences.
   */
  release(scene: Scene, command: GPUCommandContext): void {
    const runtime = this.byScene.get(scene);
    if (runtime === undefined) {
      throw new Error("Scene has no GPU Render World registration");
    }
    if (this.releasingScenes.has(scene)) {
      throw new Error("GPU Render World release is already pending");
    }
    this.releasingScenes.add(scene);
    this.releasingCommands.set(scene, command);
    try {
      this.graphics.material_store.release(runtime.materialPublication, command);
      this.graphics.texture_residency.release(runtime.materials, command);
      this.graphics.gpu_scene.release(runtime.instanceHandle, command);
      runtime.nativeMaterials?.release(command);
    } catch (error) {
      this.releasingScenes.delete(scene);
      this.releasingCommands.delete(scene);
      throw error;
    }
    command.observeSubmission({
      submitted: (fence) => {
        if (this.byScene.get(scene) === runtime) {
          this.byScene.delete(scene);
          this.classificationByScene.delete(scene);
          this.instanceColumnsByScene.delete(scene);
          // Withdrawal supersedes unsubmitted edits. Abort leaves the patch
          // intact, so the still-published world can retry it unchanged.
          this.pendingPatches.delete(scene);
        }
        this.releasingScenes.delete(scene);
        this.releasingCommands.delete(scene);
        void fence.then(
          () => this.destroyCounterSink(runtime.counterSink),
          () => undefined,
        );
      },
      aborted: () => {
        this.releasingScenes.delete(scene);
        this.releasingCommands.delete(scene);
      },
      failed: () => {},
    });
  }

  queuePatch(scene: Scene, batch: PackedScenePatchBatch): void {
    const runtime = this.byScene.get(scene);
    if (runtime === undefined) throw new Error("Scene has no GPU Render World registration");
    if (this.releasingScenes.has(scene)) {
      throw new Error("Cannot queue a patch while Scene withdrawal is pending");
    }
    this.pendingPatches.set(scene, { batch });
  }

  encodePendingPatch(scene: Scene, command: GPUCommandContext): InstancePatchResult | null {
    const pending = this.pendingPatches.get(scene);
    if (pending === undefined) {
      return null;
    }
    const runtime = this.byScene.get(scene)!;
    const batch = toInstancePatchBatch(
      pending.batch,
      runtime.materialBinSlots,
      runtime.materialDictionaryCount,
      runtime.materials,
      this.classificationByScene.get(scene)!,
    );
    const result = this.graphics.gpu_scene.patch(runtime.instanceHandle, batch, command);
    const rollbackClassification = applyClassificationPatch(
      pending.batch,
      this.classificationByScene.get(scene)!,
      runtime.materials,
    );
    this.pendingPatches.delete(scene);
    command.onAborted.addOne(() => {
      rollbackClassification();
      this.pendingPatches.set(scene, pending);
    });
    return result;
  }

  bindings(): { assets: GpuAssetBindings; scene: GpuSceneBindings } {
    return {
      assets: this.graphics.assets.bindings(),
      scene: this.graphics.gpu_scene.bindings(),
    };
  }

  evidence(): GpuRenderWorldEvidence {
    let instanceCount = 0;
    let hierarchyTraversalCapacity = 0;
    let hierarchyVisibleClusterCapacity = 0;
    let hierarchyRasterWorkCapacity = 0;
    for (const runtime of this.byScene.values()) {
      instanceCount += runtime.instanceCount;
      hierarchyTraversalCapacity += runtime.hierarchyTraversalCapacity;
      hierarchyVisibleClusterCapacity += runtime.hierarchyVisibleClusterCapacity;
      hierarchyRasterWorkCapacity += runtime.hierarchyRasterWorkCapacity;
    }
    return Object.freeze({
      schemaVersion: 3,
      sceneCount: this.byScene.size,
      instanceCount,
      hierarchyTraversalCapacity,
      hierarchyVisibleClusterCapacity,
      hierarchyRasterWorkCapacity,
      flatWorkBytes: 0,
      privateSubmitCount: 0,
    });
  }

  destroy(): void {
    for (const publication of this.nativeMaterialOwners) publication.destroy();
    this.nativeMaterialOwners.clear();
    for (const preparation of this.nativePreparation.values()) preparation.publication?.destroy();
    this.nativePreparation.clear();
    for (const runtime of this.byScene.values()) {
      runtime.nativeMaterials?.destroy();
      this.destroyCounterSink(runtime.counterSink);
    }
    this.byScene.clear();
    this.pendingPatches.clear();
    this.releasingScenes.clear();
    this.releasingCommands.clear();
    this.classificationByScene.clear();
    this.instanceColumnsByScene.clear();
    for (const buffer of this.counterSinks) this.destroyCounterSink(buffer);
  }

  appearanceMemoryEvidence(): Readonly<{
    allocatedBytes: number;
    residentBytes: number;
    retiringBytes: number;
    stagingBytes: number;
  }> {
    const total = { allocatedBytes: 0, residentBytes: 0, retiringBytes: 0, stagingBytes: 0 };
    for (const publication of this.nativeMaterialOwners) {
      const entry = publication.evidence();
      total.allocatedBytes += entry.allocatedBytes;
      total.residentBytes += entry.residentBytes;
      total.retiringBytes += entry.retiringBytes;
      total.stagingBytes += entry.stagingBytes;
    }
    return Object.freeze(total);
  }

  private createCounterSink(descriptor: GPUBufferDescriptor): GPUBuffer {
    const buffer = this.graphics.device.createBuffer(descriptor);
    this.counterSinks.add(buffer);
    const accounting = this.graphics.resource_accounting;
    if (accounting !== undefined) {
      this.accountedCounterSinks.set(
        buffer,
        accounting.created({
          kind: "buffer",
          category: "resident",
          owner: "GpuRenderWorld",
          bytes: descriptor.size,
          label: descriptor.label,
        }),
      );
    }
    return buffer;
  }

  private destroyCounterSink(buffer: GPUBuffer): void {
    if (!this.counterSinks.delete(buffer)) return;
    const handle = this.accountedCounterSinks.get(buffer);
    if (handle !== undefined) {
      this.accountedCounterSinks.delete(buffer);
      this.graphics.resource_accounting?.destroyed(handle);
    }
    buffer.destroy();
  }
}

function createPackedSceneClassificationState(
  source: VirtualGeometrySceneSource,
  materialBindingSetIds: readonly number[],
  geometryProfiles: readonly Readonly<GpuShadingGeometryProfile>[],
): PackedSceneClassificationState {
  const state: PackedSceneClassificationState = {
    materialIndices: source.materialIndices.slice(),
    geometryIndices: (source.geometryProfileIndices ?? source.geometryIndices).slice(),
    active: Uint8Array.from({ length: source.count }, (_, index) =>
      ((source.flags?.[index] ?? 7) & (GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.GeometryPending)) ===
      GPU_INSTANCE_FLAGS.Active
        ? 1
        : 0,
    ),
    binIds: new Uint8Array(source.count),
    coated: new Uint8Array(source.count),
    dependencyMasks: new Uint16Array(source.count),
    binRefCounts: new Uint32Array(64),
    standardSetRefCounts: new Uint32Array(Math.max(0, ...materialBindingSetIds) + 1),
    coatedSetRefCounts: new Uint32Array(Math.max(0, ...materialBindingSetIds) + 1),
    dependencyRefCounts: new Uint32Array(GPU_SHADING_DEPENDENCY_COUNT),
    materialBindingSetIds: Object.freeze([...materialBindingSetIds]),
    geometryProfiles: Object.freeze([...geometryProfiles]),
    transparentInstanceCount: 0,
    oitInstanceCount: 0,
    separateTranslucencyCount: 0,
    refractiveInstanceCount: 0,
    opaqueLitReceiverCount: 0,
    opaqueUnlitReceiverCount: 0,
    transparentLitReceiverCount: 0,
    revision: 1,
    summary: EMPTY_ACTIVE_SHADING_SUMMARY,
    publication: null,
  };
  for (let instanceIndex = 0; instanceIndex < source.count; instanceIndex++) {
    resolveInstanceShadingIdentity(state, instanceIndex, source.materials);
    addClassificationContribution(state, instanceIndex, source.materials);
  }
  state.summary = freezeActiveShadingSummary(state);
  return state;
}

/** Preserve classification of unchanged records. This is an authoring delta,
 * independent of which instances the current View happens to select. */
function reconcilePackedSceneClassificationState(
  source: VirtualGeometrySceneSource,
  previous: PackedSceneClassificationState,
  delta: GeometrySceneDelta,
  command: GPUCommandContext,
): PackedSceneClassificationState {
  const oldCount = previous.active.length;
  const columns = [
    "materialIndices",
    "geometryIndices",
    "active",
    "binIds",
    "coated",
    "dependencyMasks",
  ] as const;
  const snapshot = new Map<number, number[]>();
  const remember = (index: number) => {
    if (index < 0 || snapshot.has(index)) return;
    snapshot.set(
      index,
      columns.map((name) => previous[name][index]!),
    );
  };
  for (const edit of delta.edits) {
    if (edit.index < oldCount) remember(edit.index);
    remember(edit.previous);
  }
  for (const index of delta.removed) remember(index);
  const resize = <T extends Uint32Array | Uint16Array | Uint8Array>(array: T): T => {
    const Constructor = array.constructor as {
      new (length: number): T;
      new (buffer: ArrayBufferLike, offset: number, length: number): T;
    };
    const capacity = array.buffer.byteLength / array.BYTES_PER_ELEMENT;
    if (capacity >= source.count) return new Constructor(array.buffer, 0, source.count);
    const grown = new Constructor(Math.max(source.count, 64, Math.ceil(capacity * 1.5)));
    grown.set(array);
    return grown.subarray(0, source.count) as T;
  };
  const state: PackedSceneClassificationState = {
    ...previous,
    materialIndices: resize(previous.materialIndices),
    geometryIndices: resize(previous.geometryIndices),
    active: resize(previous.active),
    binIds: resize(previous.binIds),
    coated: resize(previous.coated),
    dependencyMasks: resize(previous.dependencyMasks),
    binRefCounts: previous.binRefCounts.slice(),
    standardSetRefCounts: previous.standardSetRefCounts.slice(),
    coatedSetRefCounts: previous.coatedSetRefCounts.slice(),
    dependencyRefCounts: previous.dependencyRefCounts.slice(),
    geometryProfiles: Object.freeze([...source.geometryProfiles]),
    publication: null,
  };
  // The old frame reads the immutable summary and GPU records. Its field writer
  // is excluded by ScenePublication's mutation lease until submit or abort.
  command.observeSubmission({
    submitted: () => {},
    aborted: () => {
      for (const edit of delta.edits) {
        if (edit.index >= oldCount) continue;
        const values = snapshot.get(edit.index)!;
        for (let column = 0; column < columns.length; column++)
          previous[columns[column]!][edit.index] = values[column]!;
      }
    },
    failed: () => {},
  });
  // Remove old contributions before overwriting aliased column storage.
  for (const edit of delta.edits) {
    if (edit.changed && edit.previous >= 0)
      removeClassificationContribution(state, edit.previous, source.materials, previous);
  }
  for (const index of delta.removed)
    removeClassificationContribution(state, index, source.materials, previous);
  for (const edit of delta.edits) {
    const index = edit.index;
    if (!edit.changed) {
      const values = snapshot.get(edit.previous)!;
      for (let column = 0; column < columns.length; column++)
        state[columns[column]!][index] = values[column]!;
      continue;
    }
    state.materialIndices[index] = source.materialIndices[index]!;
    state.geometryIndices[index] = (source.geometryProfileIndices ?? source.geometryIndices)[index]!;
    state.active[index] =
      ((source.flags?.[index] ?? 7) & (GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.GeometryPending)) ===
      GPU_INSTANCE_FLAGS.Active
        ? 1
        : 0;
    resolveInstanceShadingIdentity(state, index, source.materials);
    addClassificationContribution(state, index, source.materials);
  }
  return state;
}

function freezeRenderWorldShadingPublication(
  state: PackedSceneClassificationState,
  materialGeneration: number,
  textureGeneration: number,
  materialPublicationRevision: number,
): Readonly<GpuRenderWorldShadingPublication> {
  if (state.summary.revision !== state.revision) {
    throw new Error("GPU Render World shading summary revision is not atomic");
  }
  return Object.freeze({
    schemaVersion: GPU_RENDER_WORLD_SHADING_PUBLICATION_SCHEMA_VERSION as 1,
    revision: state.revision,
    materialGeneration,
    textureGeneration,
    materialPublicationRevision,
    summary: state.summary,
  });
}

function requireShadingPublication(
  state: PackedSceneClassificationState,
): Readonly<GpuRenderWorldShadingPublication> {
  if (state.publication === null) {
    throw new Error("GPU Render World shading publication is not initialized");
  }
  return state.publication;
}

/**
 * Publishes every valid association reachable by an existing geometry and
 * material dictionary. Invalid unused pairs remain explicit sentinels, while
 * any pair referenced by the source has already failed in classification.
 * Records are deduplicated only when material identity and ProgramId match;
 * geometry attributes that do not change the program remain shader data.
 */
function createPackedSceneMaterialAssociationPlan(
  materials: readonly StandardMaterial[],
  geometryProfiles: readonly Readonly<GpuShadingGeometryProfile>[],
  materialBindingSetIds: readonly number[],
): PackedSceneMaterialAssociationPlan {
  const sourceIndexByMaterialBin = new Uint32Array(materials.length * 64);
  sourceIndexByMaterialBin.fill(INVALID_MATERIAL_ASSOCIATION);
  const sources: GpuMaterialAssociationSource[] = [];
  const uniqueGeometryProfiles = new Map<number, Readonly<GpuShadingGeometryProfile>>();
  for (const profile of geometryProfiles) {
    uniqueGeometryProfiles.set(shadingGeometryProfileKey(profile), profile);
  }
  for (let materialIndex = 0; materialIndex < materials.length; materialIndex++) {
    for (const geometryProfile of uniqueGeometryProfiles.values()) {
      const material = materials[materialIndex]!;
      let identity;
      try {
        identity = deriveGpuShadingIdentity(
          shadingMaterialProfile(material, materialBindingSetIds[materialIndex]!),
          geometryProfile,
        );
      } catch (error) {
        if (
          error instanceof ShadingIdentityPublicationError &&
          (error.code === "MISSING_UV0" ||
            error.code === "MISSING_UV1" ||
            error.code === "MISSING_UV2" ||
            error.code === "MISSING_NORMAL" ||
            error.code === "MISSING_TANGENT")
        ) {
          continue;
        }
        throw error;
      }
      const lookupIndex = materialBinSlotIndex(materialIndex, identity.binId);
      if (sourceIndexByMaterialBin[lookupIndex] === INVALID_MATERIAL_ASSOCIATION) {
        const sourceIndex = sources.length;
        sourceIndexByMaterialBin[lookupIndex] = sourceIndex;
        sources.push(
          Object.freeze({
            material,
            programId: identity.programId,
            textureBindingSetId: identity.textureBindingSetId,
          }),
        );
      }
    }
  }
  return Object.freeze({
    sources: Object.freeze(sources),
    sourceIndexByMaterialBin,
  });
}

function mapMaterialAssociationSlots(
  plan: PackedSceneMaterialAssociationPlan,
  gpuSlots: readonly number[],
): Uint32Array {
  if (gpuSlots.length !== plan.sources.length) {
    throw new Error("GpuMaterialStore association slots do not match the publication plan");
  }
  const result = new Uint32Array(plan.sourceIndexByMaterialBin.length);
  for (let index = 0; index < result.length; index++) {
    const sourceIndex = plan.sourceIndexByMaterialBin[index]!;
    result[index] =
      sourceIndex === INVALID_MATERIAL_ASSOCIATION ? INVALID_MATERIAL_ASSOCIATION : gpuSlots[sourceIndex]!;
  }
  return result;
}

function materialAssociationSlot(
  slots: Readonly<Uint32Array>,
  materialCount: number,
  materialIndex: number,
  binId: number,
): number {
  if (materialIndex >= materialCount || slots.length !== materialCount * 64) {
    throw new RangeError("Material association table shape is invalid");
  }
  const slot = slots[materialBinSlotIndex(materialIndex, binId)];
  if (slot === undefined || slot === INVALID_MATERIAL_ASSOCIATION) {
    throw new ShadingIdentityPublicationError(
      "INVALID_DEPENDENCY_MASK",
      `Material ${materialIndex} has no published association for ShadingBinId ${binId}`,
    );
  }
  return slot;
}

function materialBinSlotIndex(materialIndex: number, binId: number): number {
  if (
    !Number.isInteger(materialIndex) ||
    materialIndex < 0 ||
    !Number.isInteger(binId) ||
    binId < 0 ||
    binId >= 64
  ) {
    throw new RangeError("Material/bin association index is invalid");
  }
  return materialIndex * 64 + binId;
}

interface ClassificationPatchEntry {
  readonly materialIndex: number;
  readonly active: number;
  readonly binId: number;
  readonly coated: number;
  readonly dependencyMask: number;
}

function applyClassificationPatch(
  batch: PackedScenePatchBatch,
  state: PackedSceneClassificationState,
  materials: readonly StandardMaterial[],
): () => void {
  if (batch.materials === undefined && batch.visibility === undefined) return () => {};
  const previousEntries = new Map<number, ClassificationPatchEntry>();
  const nextMaterialIndices = new Map<number, number>();
  const nextActive = new Map<number, number>();
  if (batch.materials !== undefined) {
    for (let patchIndex = 0; patchIndex < batch.materials.indices.length; patchIndex++) {
      const instanceIndex = batch.materials.indices[patchIndex]!;
      assertInstanceIndex(instanceIndex, state, `material patch indices[${patchIndex}]`);
      nextMaterialIndices.set(instanceIndex, batch.materials.materialIndices[patchIndex]!);
    }
  }
  if (batch.visibility !== undefined) {
    if (batch.visibility.indices.length !== batch.visibility.flags.length) {
      throw new RangeError("Packed Scene visibility patch indices and flags must match");
    }
    for (let patchIndex = 0; patchIndex < batch.visibility.indices.length; patchIndex++) {
      const instanceIndex = batch.visibility.indices[patchIndex]!;
      assertInstanceIndex(instanceIndex, state, `visibility patch indices[${patchIndex}]`);
      nextActive.set(
        instanceIndex,
        (batch.visibility.flags[patchIndex]! &
          (GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.GeometryPending)) ===
          GPU_INSTANCE_FLAGS.Active
          ? 1
          : 0,
      );
    }
  }
  const touched = new Set([...nextMaterialIndices.keys(), ...nextActive.keys()]);
  for (const instanceIndex of touched) {
    previousEntries.set(instanceIndex, {
      materialIndex: state.materialIndices[instanceIndex]!,
      active: state.active[instanceIndex]!,
      binId: state.binIds[instanceIndex]!,
      coated: state.coated[instanceIndex]!,
      dependencyMask: state.dependencyMasks[instanceIndex]!,
    });
  }
  const previousSummary = state.summary;
  const previousBinRefCounts = state.binRefCounts.slice();
  const previousStandardSetRefCounts = state.standardSetRefCounts.slice();
  const previousCoatedSetRefCounts = state.coatedSetRefCounts.slice();
  const previousDependencyRefCounts = state.dependencyRefCounts.slice();
  const previousTransparentInstanceCount = state.transparentInstanceCount;
  const previousOitInstanceCount = state.oitInstanceCount;
  const previousSeparateTranslucencyCount = state.separateTranslucencyCount;
  const previousRefractiveInstanceCount = state.refractiveInstanceCount;
  const previousOpaqueLitReceiverCount = state.opaqueLitReceiverCount;
  const previousOpaqueUnlitReceiverCount = state.opaqueUnlitReceiverCount;
  const previousTransparentLitReceiverCount = state.transparentLitReceiverCount;
  const previousRevision = state.revision;
  const previousPublication = state.publication;
  let changed = false;
  for (const instanceIndex of touched) {
    const materialIndex = nextMaterialIndices.get(instanceIndex) ?? state.materialIndices[instanceIndex]!;
    const active = nextActive.get(instanceIndex) ?? state.active[instanceIndex]!;
    const identity = deriveGpuShadingIdentity(
      shadingMaterialProfile(materials[materialIndex]!, state.materialBindingSetIds[materialIndex]!),
      shadingGeometryProfileFromState(state, instanceIndex),
    );
    const coated = materials[materialIndex]!.clearcoat_factor > 0 ? 1 : 0;
    if (
      materialIndex === state.materialIndices[instanceIndex] &&
      active === state.active[instanceIndex] &&
      identity.binId === state.binIds[instanceIndex] &&
      coated === state.coated[instanceIndex] &&
      identity.dependencyMask === state.dependencyMasks[instanceIndex]
    ) {
      continue;
    }
    removeClassificationContribution(state, instanceIndex, materials);
    state.materialIndices[instanceIndex] = materialIndex;
    state.active[instanceIndex] = active;
    state.binIds[instanceIndex] = identity.binId;
    state.coated[instanceIndex] = coated;
    state.dependencyMasks[instanceIndex] = identity.dependencyMask;
    addClassificationContribution(state, instanceIndex, materials);
    changed = true;
  }
  if (changed) {
    state.revision = nextRevision(state.revision);
    state.summary = freezeActiveShadingSummary(state);
    const current = requireShadingPublication(state);
    state.publication = freezeRenderWorldShadingPublication(
      state,
      current.materialGeneration,
      current.textureGeneration,
      current.materialPublicationRevision,
    );
  }
  return () => {
    for (const [instanceIndex, previous] of previousEntries) {
      state.materialIndices[instanceIndex] = previous.materialIndex;
      state.active[instanceIndex] = previous.active;
      state.binIds[instanceIndex] = previous.binId;
      state.coated[instanceIndex] = previous.coated;
      state.dependencyMasks[instanceIndex] = previous.dependencyMask;
    }
    state.binRefCounts.set(previousBinRefCounts);
    state.standardSetRefCounts.set(previousStandardSetRefCounts);
    state.coatedSetRefCounts.set(previousCoatedSetRefCounts);
    state.dependencyRefCounts.set(previousDependencyRefCounts);
    state.transparentInstanceCount = previousTransparentInstanceCount;
    state.oitInstanceCount = previousOitInstanceCount;
    state.separateTranslucencyCount = previousSeparateTranslucencyCount;
    state.refractiveInstanceCount = previousRefractiveInstanceCount;
    state.opaqueLitReceiverCount = previousOpaqueLitReceiverCount;
    state.opaqueUnlitReceiverCount = previousOpaqueUnlitReceiverCount;
    state.transparentLitReceiverCount = previousTransparentLitReceiverCount;
    state.revision = previousRevision;
    state.summary = previousSummary;
    state.publication = previousPublication;
  };
}

function resolveInstanceShadingIdentity(
  state: PackedSceneClassificationState,
  instanceIndex: number,
  materials: readonly StandardMaterial[],
): void {
  const materialIndex = state.materialIndices[instanceIndex]!;
  const identity = deriveGpuShadingIdentity(
    shadingMaterialProfile(materials[materialIndex]!, state.materialBindingSetIds[materialIndex]!),
    shadingGeometryProfileFromState(state, instanceIndex),
  );
  state.binIds[instanceIndex] = identity.binId;
  state.coated[instanceIndex] = materials[materialIndex]!.clearcoat_factor > 0 ? 1 : 0;
  state.dependencyMasks[instanceIndex] = identity.dependencyMask;
}

function shadingMaterialProfile(
  material: StandardMaterial,
  textureBindingSetId: number,
): GpuShadingMaterialProfile {
  // The physical set is a binding choice, never a closure/program identity.
  residentSamplingProfile(textureBindingSetId);
  const hasBaseTexture = material.texture_albedo !== undefined;
  const hasOrmTexture = !material.is_unlit && material.texture_orm !== undefined;
  const hasNormalTexture = !material.is_unlit && material.texture_normal !== undefined;
  const hasEmissiveTexture = !material.is_unlit && material.texture_emissive !== undefined;
  const hasOcclusionTexture = !material.is_unlit && material.texture_occlusion !== undefined;
  const extensionTextures = !material.is_unlit
    ? ([
        [material.texture_specular, material.specular_uv_set],
        [material.texture_specular_color, material.specular_color_uv_set],
        [material.clearcoat_factor > 0 ? material.texture_clearcoat : undefined, material.clearcoat_uv_set],
        [
          material.clearcoat_factor > 0 ? material.texture_clearcoat_roughness : undefined,
          material.clearcoat_roughness_uv_set,
        ],
        [
          material.clearcoat_factor > 0 ? material.texture_clearcoat_normal : undefined,
          material.clearcoat_normal_uv_set,
        ],
      ] as const)
    : [];
  let requiredUvSetsMask = 0;
  if (hasBaseTexture) requiredUvSetsMask |= uvSetMask(material.base_color_uv_set, material.name);
  if (hasOrmTexture) requiredUvSetsMask |= uvSetMask(material.orm_uv_set, material.name);
  if (hasNormalTexture) requiredUvSetsMask |= uvSetMask(material.normal_uv_set, material.name);
  if (hasEmissiveTexture) requiredUvSetsMask |= uvSetMask(material.emissive_uv_set, material.name);
  if (hasOcclusionTexture) requiredUvSetsMask |= uvSetMask(material.occlusion_uv_set, material.name);
  for (const [texture, uvSet] of extensionTextures) {
    if (texture !== undefined) requiredUvSetsMask |= uvSetMask(uvSet, material.name);
  }
  return {
    shadingModel: material.is_unlit ? "unlit" : "standard-pbr",
    hasBaseTexture,
    hasOrmTexture,
    hasNormalTexture,
    hasEmissiveTexture,
    hasOcclusionTexture,
    hasExtensionTexture: extensionTextures.some(([texture]) => texture !== undefined),
    requiredUvSetsMask,
    textureBindingSetId,
  };
}

function uvSetMask(uvSet: number, materialName: string): number {
  if (!Number.isInteger(uvSet) || uvSet < 0 || uvSet > 2) {
    throw new RangeError(`Material '${materialName}' requests unsupported TEXCOORD_${uvSet}`);
  }
  return 1 << uvSet;
}

function shadingGeometryProfileFromState(
  state: PackedSceneClassificationState,
  instanceIndex: number,
): Readonly<GpuShadingGeometryProfile> {
  return state.geometryProfiles[state.geometryIndices[instanceIndex]!]!;
}

function addClassificationContribution(
  state: PackedSceneClassificationState,
  instanceIndex: number,
  materials: readonly StandardMaterial[],
): void {
  if (state.active[instanceIndex] === 0) return;
  const material = materials[state.materialIndices[instanceIndex]!]!;
  const transparent = isTransparentMaterial(material);
  if (transparent) {
    state.transparentInstanceCount = incrementU32(
      state.transparentInstanceCount,
      "Transparent instance count",
    );
    if (material.transmission_factor > 0) {
      state.refractiveInstanceCount = incrementU32(
        state.refractiveInstanceCount,
        "Refractive transmission instance count",
      );
    } else if (material.transparency_order === "oit") {
      state.oitInstanceCount = incrementU32(state.oitInstanceCount, "OIT instance count");
    } else {
      state.separateTranslucencyCount = incrementU32(
        state.separateTranslucencyCount,
        "Separate translucency instance count",
      );
    }
  }
  const dependencyMask = state.dependencyMasks[instanceIndex]!;
  updateDependencyRefCounts(state.dependencyRefCounts, dependencyMask, 1);
  const lit = (dependencyMask & GPU_SHADING_DEPENDENCY.Lit) !== 0;
  if (transparent) {
    if (lit)
      state.transparentLitReceiverCount = incrementU32(
        state.transparentLitReceiverCount,
        "Transparent lit receiver count",
      );
    return;
  }
  const binId = state.binIds[instanceIndex]!;
  state.binRefCounts[binId] = incrementU32(state.binRefCounts[binId]!, `Bin ${binId} refcount`);
  const setId = state.materialBindingSetIds[state.materialIndices[instanceIndex]!]!;
  const familyCounts =
    state.coated[instanceIndex] !== 0 ? state.coatedSetRefCounts : state.standardSetRefCounts;
  familyCounts[setId] = incrementU32(familyCounts[setId]!, `Surface set ${setId} family refcount`);
  if (lit) {
    state.opaqueLitReceiverCount = incrementU32(state.opaqueLitReceiverCount, "Opaque lit receiver count");
  } else {
    state.opaqueUnlitReceiverCount = incrementU32(
      state.opaqueUnlitReceiverCount,
      "Opaque unlit receiver count",
    );
  }
}

function removeClassificationContribution(
  state: PackedSceneClassificationState,
  instanceIndex: number,
  materials: readonly StandardMaterial[],
  records = state,
): void {
  if (records.active[instanceIndex] === 0) return;
  const material = materials[records.materialIndices[instanceIndex]!]!;
  const transparent = isTransparentMaterial(material);
  if (transparent) {
    state.transparentInstanceCount = decrementU32(
      state.transparentInstanceCount,
      "Transparent instance count",
    );
    if (material.transmission_factor > 0) {
      state.refractiveInstanceCount = decrementU32(
        state.refractiveInstanceCount,
        "Refractive transmission instance count",
      );
    } else if (material.transparency_order === "oit") {
      state.oitInstanceCount = decrementU32(state.oitInstanceCount, "OIT instance count");
    } else {
      state.separateTranslucencyCount = decrementU32(
        state.separateTranslucencyCount,
        "Separate translucency instance count",
      );
    }
  }
  const dependencyMask = records.dependencyMasks[instanceIndex]!;
  updateDependencyRefCounts(state.dependencyRefCounts, dependencyMask, -1);
  const lit = (dependencyMask & GPU_SHADING_DEPENDENCY.Lit) !== 0;
  if (transparent) {
    if (lit)
      state.transparentLitReceiverCount = decrementU32(
        state.transparentLitReceiverCount,
        "Transparent lit receiver count",
      );
    return;
  }
  const binId = records.binIds[instanceIndex]!;
  state.binRefCounts[binId] = decrementU32(state.binRefCounts[binId]!, `Bin ${binId} refcount`);
  const setId = records.materialBindingSetIds[records.materialIndices[instanceIndex]!]!;
  const familyCounts =
    records.coated[instanceIndex] !== 0 ? state.coatedSetRefCounts : state.standardSetRefCounts;
  familyCounts[setId] = decrementU32(familyCounts[setId]!, `Surface set ${setId} family refcount`);
  if (lit) {
    state.opaqueLitReceiverCount = decrementU32(state.opaqueLitReceiverCount, "Opaque lit receiver count");
  } else {
    state.opaqueUnlitReceiverCount = decrementU32(
      state.opaqueUnlitReceiverCount,
      "Opaque unlit receiver count",
    );
  }
}

function updateDependencyRefCounts(counts: Uint32Array, dependencyMask: number, delta: 1 | -1): void {
  for (let bit = 0; bit < counts.length; bit++) {
    if ((dependencyMask & (1 << bit)) === 0) continue;
    counts[bit] =
      delta === 1
        ? incrementU32(counts[bit]!, `Dependency ${bit} refcount`)
        : decrementU32(counts[bit]!, `Dependency ${bit} refcount`);
  }
}

function freezeActiveShadingSummary(state: PackedSceneClassificationState): Readonly<ActiveShadingSummary> {
  let activeBinMaskLo = 0;
  let activeBinMaskHi = 0;
  for (let binId = 0; binId < state.binRefCounts.length; binId++) {
    if (state.binRefCounts[binId] === 0) continue;
    if (binId < 32) activeBinMaskLo = (activeBinMaskLo | (1 << binId)) >>> 0;
    else activeBinMaskHi = (activeBinMaskHi | (1 << (binId - 32))) >>> 0;
  }
  let dependencyMask = 0;
  for (let bit = 0; bit < state.dependencyRefCounts.length; bit++) {
    if (state.dependencyRefCounts[bit] !== 0) dependencyMask |= 1 << bit;
  }
  return Object.freeze({
    binRefCounts: state.binRefCounts.slice(),
    standardSetRefCounts: state.standardSetRefCounts.slice(),
    coatedSetRefCounts: state.coatedSetRefCounts.slice(),
    activeBinMaskLo,
    activeBinMaskHi,
    opaqueLitReceiverCount: state.opaqueLitReceiverCount,
    opaqueUnlitReceiverCount: state.opaqueUnlitReceiverCount,
    transparentLitReceiverCount: state.transparentLitReceiverCount,
    dependencyMask,
    revision: state.revision,
  });
}

const EMPTY_ACTIVE_SHADING_SUMMARY: Readonly<ActiveShadingSummary> = Object.freeze({
  binRefCounts: new Uint32Array(64),
  standardSetRefCounts: new Uint32Array(4),
  coatedSetRefCounts: new Uint32Array(4),
  activeBinMaskLo: 0,
  activeBinMaskHi: 0,
  opaqueLitReceiverCount: 0,
  opaqueUnlitReceiverCount: 0,
  transparentLitReceiverCount: 0,
  dependencyMask: 0,
  revision: 0,
});

function incrementU32(value: number, label: string): number {
  if (value >= 0xffffffff) throw new RangeError(`${label} overflow`);
  return value + 1;
}

function decrementU32(value: number, label: string): number {
  if (value === 0) throw new Error(`${label} underflow`);
  return value - 1;
}

function nextRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 0xffffffff) {
    throw new RangeError("World shading publication revision exhausted");
  }
  return value + 1;
}

function assertInstanceIndex(
  instanceIndex: number,
  state: PackedSceneClassificationState,
  label: string,
): void {
  if (instanceIndex >= state.materialIndices.length) {
    throw new RangeError(`Packed Scene ${label} is outside the instance set`);
  }
}

function isTransparentMaterial(material: StandardMaterial): boolean {
  return materialCoverageMode(material) === "transparent";
}

function toInstancePatchBatch(
  batch: PackedScenePatchBatch,
  materialBinSlots: Readonly<Uint32Array>,
  materialDictionaryCount: number,
  materialsDictionary: readonly StandardMaterial[],
  state: PackedSceneClassificationState,
): InstancePatchBatch {
  const materials = batch.materials;
  if (materials === undefined) {
    return {
      frameId: batch.frameId,
      staticInstances: batch.staticInstances,
      transforms: batch.transforms,
      visibility: batch.visibility,
    };
  }
  if (materials.indices.length !== materials.materialIndices.length) {
    throw new RangeError("Packed Scene material patch indices and materialIndices must match");
  }
  const materialHandles = new Uint32Array(materials.materialIndices.length);
  const flags = new Uint32Array(materials.materialIndices.length);
  const windParams = new Uint32Array(materials.materialIndices.length);
  for (let index = 0; index < materials.materialIndices.length; index++) {
    const instanceIndex = materials.indices[index]!;
    assertInstanceIndex(instanceIndex, state, `material patch indices[${index}]`);
    const dictionaryIndex = materials.materialIndices[index]!;
    if (dictionaryIndex >= materialDictionaryCount) {
      throw new RangeError(`Packed Scene materialIndices[${index}] is outside the material dictionary`);
    }
    const material = materialsDictionary[dictionaryIndex]!;
    const identity = deriveGpuShadingIdentity(
      shadingMaterialProfile(material, state.materialBindingSetIds[dictionaryIndex]!),
      shadingGeometryProfileFromState(state, instanceIndex),
    );
    materialHandles[index] = materialAssociationSlot(
      materialBinSlots,
      materialDictionaryCount,
      dictionaryIndex,
      identity.binId,
    );
    flags[index] = materialClassificationFlags(material, identity.binId, 0);
    windParams[index] = packMaterialWindParams(material);
  }
  return {
    frameId: batch.frameId,
    staticInstances: batch.staticInstances,
    transforms: batch.transforms,
    materials: { indices: materials.indices, materialHandles, flags, windParams },
    visibility: batch.visibility,
  };
}

function packMaterialWindParams(material: StandardMaterial): number {
  if (!isMaterialWindAnimated(material)) {
    return 0;
  }
  return packGpuWindParams(
    material.wind_strength,
    material.wind_flutter,
    material.wind_vertex_color_weights,
  );
}

function materialClassificationFlags(
  material: StandardMaterial,
  shadingBinId: number,
  sourceFlags: number,
): number {
  let flags = (sourceFlags & ~GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK) >>> 0;
  const coverage = materialCoverageMode(material);
  if (coverage === "masked") {
    flags |= GPU_INSTANCE_FLAGS.AlphaTested;
  } else if (coverage === "transparent") {
    flags |= GPU_INSTANCE_FLAGS.Transparent;
    const solidFullRefractiveShadow =
      (material.transmission_factor ?? 0) >= 0.95 &&
      (material.diffuse_color?.a ?? 1) >= 0.99 &&
      (material.thickness_factor ?? 0) > 1e-5 &&
      (material.roughness_factor ?? 1) <= 0.08;
    if (!solidFullRefractiveShadow) {
      flags |= GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow;
    }
  }
  if (material.draw_side === DrawSide.Double) {
    flags |= GPU_INSTANCE_FLAGS.DoubleSided;
  }
  if (material.is_unlit) {
    flags |= GPU_INSTANCE_FLAGS.Unlit;
  }
  if (isMaterialWindAnimated(material)) {
    flags |= GPU_INSTANCE_FLAGS.WindAnimated;
  }
  if (!material.weather_response) {
    flags |= GPU_INSTANCE_FLAGS.NoSurfaceWeather;
  }
  return encodeInstanceShadingBinId(flags, shadingBinId);
}

function validateVirtualSource(
  source: VirtualGeometrySceneSource,
  bindings?: GeometryProductGpuBindingsV1,
  selected?: readonly number[],
): void {
  const product = source;
  if (!Number.isSafeInteger(source.count) || source.count <= 0) {
    throw new RangeError("Virtual Product scene count must be positive");
  }
  if (
    !Number.isSafeInteger(product.assetCount) ||
    product.assetCount <= 0 ||
    (source.geometryProfileIndices === undefined && product.geometryProfiles.length !== product.assetCount) ||
    product.geometryProfiles.length === 0
  ) {
    throw new RangeError("Virtual Product asset/profile dictionary is invalid");
  }
  for (const [name, value] of [
    ["hierarchyMaxDepth", product.hierarchyMaxDepth],
    ["hierarchyTraversalCapacity", product.hierarchyTraversalCapacity],
    ["hierarchyVisibleClusterCapacity", product.hierarchyVisibleClusterCapacity],
    ["hierarchyRasterWorkCapacity", product.hierarchyRasterWorkCapacity],
  ] as const) {
    if (
      !Number.isSafeInteger(value) ||
      value > 0xffffffff ||
      (name === "hierarchyMaxDepth" ? value < 0 : value <= 0)
    ) {
      throw new RangeError(
        `Virtual Product ${name} must be a ${name === "hierarchyMaxDepth" ? "non-negative" : "positive"} u32`,
      );
    }
  }
  if (
    bindings &&
    ((bindings.productGeneration === 0 && source.productGenerations === undefined) ||
      bindings.productGeneration >= 0xffffffff ||
      bindings.productTableSlot < 0 ||
      bindings.productTableSlot >= 0xffffffff)
  ) {
    throw new RangeError("Virtual Product GPU identity is invalid");
  }
  assertLength(source.geometryIndices, source.count, "geometryIndices");
  if (source.geometryProfileIndices)
    assertLength(source.geometryProfileIndices, source.count, "geometryProfileIndices");
  if ((source.productTableSlots === undefined) !== (source.productGenerations === undefined)) {
    throw new RangeError("Virtual Product per-instance identity arrays must be supplied together");
  }
  if (source.productTableSlots !== undefined)
    assertLength(source.productTableSlots, source.count, "productTableSlots");
  if (source.productGenerations !== undefined)
    assertLength(source.productGenerations, source.count, "productGenerations");
  assertLength(source.materialIndices, source.count, "materialIndices");
  assertLength(source.currentTransforms, source.count * 16, "currentTransforms");
  if (source.previousTransforms)
    assertLength(source.previousTransforms, source.count * 16, "previousTransforms");
  if (source.deformationRevisions)
    assertLength(source.deformationRevisions, source.count, "deformationRevisions");
  if (source.deformationMotionValid)
    assertLength(source.deformationMotionValid, source.count, "deformationMotionValid");
  assertLength(source.boundsSpheres, source.count * 4, "boundsSpheres");
  if (source.boundsMin) assertLength(source.boundsMin, source.count * 3, "boundsMin");
  if (source.boundsMax) assertLength(source.boundsMax, source.count * 3, "boundsMax");
  if (source.flags) assertLength(source.flags, source.count, "flags");
  if (source.debugIds) assertLength(source.debugIds, source.count, "debugIds");
  if (source.materials.length === 0) throw new RangeError("Virtual Product scene requires materials");
  for (let ordinal = 0; ordinal < (selected?.length ?? source.count); ordinal++) {
    const index = selected?.[ordinal] ?? ordinal;
    if (source.geometryIndices[index]! >= product.assetCount) {
      throw new RangeError(`geometryIndices[${index}] is outside the Product asset dictionary`);
    }
    if ((source.geometryProfileIndices ?? source.geometryIndices)[index]! >= product.geometryProfiles.length)
      throw new RangeError(`geometryProfileIndices[${index}] is outside the appearance profile dictionary`);
    if (source.materialIndices[index]! >= source.materials.length) {
      throw new RangeError(`materialIndices[${index}] is outside the material dictionary`);
    }
  }
}

function assertLength(value: ArrayLike<unknown>, expected: number, label: string): void {
  if (value.length !== expected) {
    throw new RangeError(`${label} length ${value.length} does not match ${expected}`);
  }
}

interface AppearanceCapture {
  readonly materials: readonly StandardMaterial[];
  readonly revisions: readonly number[];
  readonly textures: ReadonlyMap<Texture, number>;
  readonly profiles: ReadonlySet<number>;
}
function captureAppearance(source: VirtualGeometrySceneSource): AppearanceCapture {
  return {
    materials: [...source.materials],
    revisions: source.materials.map((material) => material.onStructureChanged.generation),
    textures: new Map(
      source.materials.flatMap((material) =>
        material.textures.map((texture) => [texture, texture.onChanged.generation] as const),
      ),
    ),
    profiles: new Set(source.geometryProfiles.map(shadingGeometryProfileKey)),
  };
}
function sameAppearance(previous: AppearanceCapture | undefined, next: AppearanceCapture): boolean {
  if (previous === next) return true;
  return (
    previous !== undefined &&
    previous.materials.length === next.materials.length &&
    next.materials.every(
      (material, index) =>
        previous.materials[index] === material && previous.revisions[index] === next.revisions[index],
    ) &&
    next.textures.size === previous.textures.size &&
    [...next.textures].every(([texture, revision]) => previous.textures.get(texture) === revision) &&
    [...next.profiles].every((profile) => previous.profiles.has(profile))
  );
}
