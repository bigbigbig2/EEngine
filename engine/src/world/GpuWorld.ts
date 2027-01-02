/**
 * Single Authoritative GpuWorld Coordinator (Stage 2 Closure — World Contract Owner).
 *
 * Directly owns and drives the production scene-frame world lifecycle:
 *   - Per-scene Core-8 wide `CWBVH-8` (`WorldSceneQuery`) creation, preparation & fence retirement
 *   - Per-scene permanent `UnifiedTransportPass` preparation & retirement
 *   - Per-scene GPU dynamic deformation admission, live bone/morph upload & `DeformationComputePass`
 *     + `DeformedGeometryPass` (0 B / 0 Pass when `scene.deformations.length === 0`)
 *   - Authoritative coordination of `GpuRenderWorld` patch upload, `LightDatabase` update, and
 *     `SharedTraversalWorkspace` frame begin
 *   - Live runtime compliance introspection via `snapshotRuntimePipelineAudit(device)` (ZERO hardcoded booleans)
 *
 * Production materials (`GpuNativeMaterialPublication`) and production lights (`LightDatabase`)
 * are the single authoritative GPU tables across the entire engine (zero dual-track test tables).
 */

import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { GpuSceneBindings } from "../gpu/GpuScene.js";
import type { GPULightCollection } from "../gpu/LightDatabase.js";
import { PipelineCompilationQueue } from "../gpu/PipelineCompilationQueue.js";
import {
  snapshotRuntimePipelineAudit,
  type RuntimePipelineAuditSnapshot
} from "../gpu/RuntimePipelineAudit.js";
import type { ScenePublication } from "../gpu/ScenePublication.js";
import type { GlobalWindField } from "../render/foliage/GlobalWindField.js";
import type { FoliageWindSnapshot } from "../render/foliage/WindState.js";
import { UnifiedTransportPass } from "../render/transport/UnifiedTransportPass.js";
import {
  hasActiveWorldSceneQueryConsumer,
  WorldSceneQuery,
  type WorldSceneQueryDemand,
  type WorldSceneQuerySnapshot
} from "../render/WorldSceneQuery.js";
import type { Scene, SceneDeformation } from "../scene/Scene.js";
import { CORE8_WORLD_ABI_VERSION } from "./Core8WorldAbi.js";
import {
  DEFORM_BASE_VERTEX_STRIDE_BYTES,
  DEFORM_SKIN_STRIDE_BYTES,
  DeformationComputePass,
  normalizeDeformBaseVertices64B,
  type DeformationBatchItem,
  type DeformedFrameProduct
} from "./DeformationComputePass.js";
import { DeformedGeometryPass } from "./DeformedGeometryPass.js";
import type { SharedTraversalWorkspaceEvidence } from "./SharedTraversalWorkspace.js";

export interface GpuWorldProductionSnapshot {
  readonly abiVersion: number;
  readonly publicationEpoch: number;
  readonly instanceCount: number;
  readonly materialCount: number;
  readonly lightCount: number;
  readonly deformedInstanceCount: number;
  readonly hasRealVirtualGeometry: boolean;
  readonly hasCore8SpatialQuery: boolean;
  /** Dynamically observed across all actually compiled production pipelines on this GPUDevice (never hardcoded). */
  readonly maxObservedStorageBuffersPerStage: number;
  readonly core8Compliant: boolean;
  readonly fragmentUavFree: boolean;
  readonly hardwareEarlyZPreserved: boolean;
  readonly auditedPipelineCount: number;
  readonly sharedWorkspace: SharedTraversalWorkspaceEvidence | null;
  readonly runtimeAudit: RuntimePipelineAuditSnapshot;
}

export interface GpuWorldPrepareSceneFrameInput {
  readonly scene: Scene;
  readonly runtime: GpuRenderWorldRuntime;
  readonly command: GPUCommandContext;
  readonly publication: ScenePublication | undefined;
  readonly hasDeferredSceneTransaction: boolean;
  readonly lights: GPULightCollection;
  readonly updateLights: boolean;
  readonly shadowIdsChanged: boolean;
  readonly authoredEnvironment: boolean;
  readonly demand: WorldSceneQueryDemand;
  readonly priorityCenter: readonly [number, number, number];
  readonly priorityHalfExtent: number;
  readonly trailingTransactions: boolean;
  readonly windOwner: GlobalWindField | null;
  readonly windSnapshot: FoliageWindSnapshot;
  readonly pipelineDependencies: readonly number[];
  readonly lastFence: Promise<void>;
  readonly getStreaming: ConstructorParameters<typeof WorldSceneQuery>[1];
  readonly ordinaryIncidentWanted: boolean;
  readonly timeSeconds: number;
}

export interface WorldFrameSnapshot {
  readonly publicationEpoch: number;
  readonly coverageChanged: boolean;
  readonly patch: ReturnType<GraphicsContext["render_world"]["encodePendingPatch"]>;
  readonly query: WorldSceneQuerySnapshot | null;
  readonly incident: UnifiedTransportPass | null;
  readonly incidentReady: boolean;
  readonly deformedFrame: DeformedFrameProduct | null;
  readonly deformedGeometryPass: DeformedGeometryPass | null;
  readonly sceneBindings: GpuSceneBindings;
  readonly workspaceEvidence: SharedTraversalWorkspaceEvidence;
  readonly needsProducts: boolean;
}

interface UploadedSceneDeformation {
  readonly source: SceneDeformation;
  readonly baseVertices: GPUBuffer;
  readonly skinData: GPUBuffer;
  readonly boneMatrices: GPUBuffer;
  readonly morphDeltas: GPUBuffer;
  readonly indexOffset: number;
  readonly indexCount: number;
  uploadedRevision: number;
}

interface SceneDeformationRuntime {
  topologyRevision: number;
  indicesBuffer: GPUBuffer | null;
  readonly records: UploadedSceneDeformation[];
  lastFrame: DeformedFrameProduct | null;
}

interface SceneWorldState {
  query: WorldSceneQuery | null;
  incident: UnifiedTransportPass | null;
  deformations: SceneDeformationRuntime | null;
  preparePromise: Promise<void> | null;
}

/**
 * Single authoritative Layer-1 World coordinator.
 * Owns per-scene `WorldSceneQuery`, `UnifiedTransportPass`, and GPU deformation resources while
 * driving `GpuRenderWorld`, `LightDatabase`, and `SharedTraversalWorkspace` per frame.
 */
export class GpuWorld {
  private readonly device: GPUDevice;
  private readonly scenes = new Map<Scene, SceneWorldState>();

  private publicationEpoch = 0;
  private lastRuntime: GpuRenderWorldRuntime | null = null;
  private lastSceneBindings: GpuSceneBindings | null = null;
  private lastQuerySnapshot: WorldSceneQuerySnapshot | null = null;
  private lastWorkspaceEvidence: SharedTraversalWorkspaceEvidence | null = null;
  private lastLightCount = 0;
  private lastDeformedCount = 0;

  // Strictly lazy on-demand deformation compute + raster owners (0 B on static scenes).
  private deformationPass: DeformationComputePass | null = null;
  private deformedGeometryPass: DeformedGeometryPass | null = null;
  private destroyed = false;

  constructor(private readonly graphics: GraphicsContext) {
    this.device = graphics.device;
  }

  private obtainSceneState(scene: Scene): SceneWorldState {
    let state = this.scenes.get(scene);
    if (state === undefined) {
      state = { query: null, incident: null, deformations: null, preparePromise: null };
      this.scenes.set(scene, state);
    }
    return state;
  }

  /** Read-only access to a scene's live `WorldSceneQuerySnapshot` (used by transportAvailability). */
  activeQuerySnapshot(scene: Scene): WorldSceneQuerySnapshot | null {
    return this.scenes.get(scene)?.query?.currentSnapshot ?? null;
  }

  /** Read-only access to a scene's live `UnifiedTransportPass` (used by audit diagnostics). */
  activeIncidentPass(scene: Scene): UnifiedTransportPass | null {
    return this.scenes.get(scene)?.incident ?? null;
  }

  /** True when a scene has an active `WorldSceneQuery` awaiting release. */
  hasSceneQuery(scene: Scene): boolean {
    return (this.scenes.get(scene)?.query ?? null) !== null;
  }

  /**
   * Authoritative per-scene frame publication driven by `GpuWorld`.
   * Executes material frame prep, instance patch upload, light table update, Core-8 CWBVH-8
   * preparation, dynamic deformation compute, and `UnifiedTransportPass` readiness in ONE entry point.
   */
  prepareSceneFrame(input: GpuWorldPrepareSceneFrameInput): WorldFrameSnapshot {
    if (this.destroyed) {
      throw new Error("GpuWorld has been destroyed");
    }
    const { scene, runtime, command } = input;
    const state = this.obtainSceneState(scene);
    const material = runtime.nativeMaterials!;

    // 1. Authoritative material & instance patch publication on the single production GPU scene.
    const coverageChanged = material.prepareFrame(command);
    const patch = input.hasDeferredSceneTransaction
      ? null
      : (input.publication?.encodeFields(this.graphics.render_world, command) ??
        this.graphics.render_world.encodePendingPatch(scene, command));

    // 2. Authoritative production LightDatabase update (single light table, zero dual-track copy).
    if (input.updateLights) {
      input.lights.update(command, input.shadowIdsChanged, input.authoredEnvironment);
    }

    // 3. Begin frame on the single serially-reused SharedTraversalWorkspace (Main + Shadow views).
    this.graphics.shared_traversal.beginFrame();
    const workspaceEvidence = this.graphics.shared_traversal.evidence();

    // 4. Authoritative per-scene Core-8 CWBVH-8 WorldSceneQuery preparation.
    let query: WorldSceneQuerySnapshot | null = null;
    if (hasActiveWorldSceneQueryConsumer(input.demand)) {
      const products = input.publication?.products ?? [];
      if (products.length === 0) {
        return {
          publicationEpoch: this.publicationEpoch,
          coverageChanged,
          patch,
          query: null,
          incident: null,
          incidentReady: false,
          deformedFrame: null,
          deformedGeometryPass: null,
          sceneBindings: this.graphics.render_world.bindings().scene,
          workspaceEvidence,
          needsProducts: true
        };
      }
      if (state.query?.retired) {
        state.query.retire(input.lastFence);
        state.query = null;
      }
      state.query ??= new WorldSceneQuery(this.graphics, input.getStreaming);
      query = PipelineCompilationQueue.forDevice(this.device).withScope(
        { caller: "GpuWorld.worldQuery", phase: "gi-world", dependencies: input.pipelineDependencies },
        () =>
          state.query!.prepare(command, {
            runtime,
            products,
            priorityCenter: input.priorityCenter,
            priorityHalfExtent: input.priorityHalfExtent,
            trailingTransactions: input.trailingTransactions,
            demand: input.demand,
            windOwner: input.windOwner ?? undefined,
            windSnapshot: input.windSnapshot,
            pipelineDependencies: input.pipelineDependencies
          })
      );
    }

    // 5. On-demand GPU dynamic deformation (0 B / 0 Pass when scene.deformations is empty).
    const deformedFrame = this.encodeSceneDeformations(
      scene,
      state,
      command.gpu_encoder,
      input.timeSeconds,
      input.windSnapshot
    );
    const hasDeformedOverlay = deformedFrame !== null && deformedFrame.count > 0;

    // 6. Authoritative per-scene UnifiedTransportPass preparation / retirement.
    let incidentReady = !input.ordinaryIncidentWanted;
    if (input.ordinaryIncidentWanted && query) {
      state.incident ??= new UnifiedTransportPass(this.device, this.graphics.resource_accounting);
      incidentReady = state.incident.prepare(query, hasDeformedOverlay);
    } else if (state.incident && !input.ordinaryIncidentWanted) {
      state.incident.retire();
      state.incident = null;
    }

    // 7. Advance authoritative world publication epoch & snapshot pointers.
    const sceneBindings = this.graphics.render_world.bindings().scene;
    this.lastRuntime = runtime;
    this.lastSceneBindings = sceneBindings;
    this.lastQuerySnapshot = query;
    this.lastWorkspaceEvidence = workspaceEvidence;
    this.lastLightCount = input.lights.activeLocalLightIds.length;
    this.lastDeformedCount = deformedFrame?.count ?? 0;
    this.publicationEpoch++;

    return {
      publicationEpoch: this.publicationEpoch,
      coverageChanged,
      patch,
      query,
      incident: input.ordinaryIncidentWanted && incidentReady ? state.incident : null,
      incidentReady,
      deformedFrame,
      deformedGeometryPass: hasDeformedOverlay ? this.deformedGeometryPass : null,
      sceneBindings,
      workspaceEvidence,
      needsProducts: false
    };
  }

  /** Retire an unused scene query after the batch submission fence commits. */
  retireIdleQuery(scene: Scene, fence: Promise<void>): void {
    const state = this.scenes.get(scene);
    if (state?.query) {
      state.query.retire(fence);
      state.query = null;
    }
  }

  /** Fence-safe release of all world-owned scene query, transport, and deformation GPU resources. */
  releaseScene(scene: Scene, fence: Promise<void>): Promise<void> | undefined {
    const state = this.scenes.get(scene);
    if (state === undefined) {
      return undefined;
    }
    this.scenes.delete(scene);
    state.incident?.retire();
    state.incident = null;
    this.destroySceneDeformations(state);
    const query = state.query;
    state.query = null;
    return query?.releaseWorld(fence);
  }

  /** Pre-prepares GPU dynamic deformation compute pipeline and authored `StandardMaterial` textures for `scene`. */
  async prepareSceneDeformations(scene: Scene): Promise<void> {
    if (this.destroyed) {
      return;
    }
    await scene.whenDeformationMaterialsReady();
    scene.syncModelDeformations();
    const defs = scene.deformations;
    if (defs.length === 0) {
      return;
    }
    this.deformationPass ??= new DeformationComputePass(this.device, this.graphics.resource_accounting);
    this.deformedGeometryPass ??= new DeformedGeometryPass(this.device, this.graphics.resource_accounting);
    await Promise.all([
      this.deformationPass.prepare(),
      this.deformedGeometryPass.prepareMaterials(defs.map((d) => d.material))
    ]);
  }

  private encodeSceneDeformations(
    scene: Scene,
    state: SceneWorldState,
    encoder: GPUCommandEncoder,
    timeSeconds: number,
    windSnapshot: FoliageWindSnapshot
  ): DeformedFrameProduct | null {
    scene.syncModelDeformations();
    const defs = scene.deformations;
    if (defs.length === 0) {
      if (state.deformations !== null) {
        this.destroySceneDeformations(state);
      }
      return null;
    }

    this.deformationPass ??= new DeformationComputePass(this.device, this.graphics.resource_accounting);
    this.deformedGeometryPass ??= new DeformedGeometryPass(this.device, this.graphics.resource_accounting);
    if (!this.deformationPass.isReady) {
      state.preparePromise ??= Promise.all([
        this.deformationPass.prepare(),
        this.deformedGeometryPass.prepareMaterials(defs.map((d) => d.material))
      ])
        .then(() => undefined)
        .finally(() => {
          state.preparePromise = null;
        });
      return null;
    }

    if (
      state.deformations === null ||
      state.deformations.topologyRevision !== scene.deformationTopologyRevision
    ) {
      this.destroySceneDeformations(state);
      state.deformations = this.uploadSceneDeformations(defs, scene.deformationTopologyRevision);
      this.deformationPass.resetHistory();
    }

    const runtime = state.deformations;
    const windSpeed = Math.max(0, windSnapshot.speed + windSnapshot.gust);
    const windDirStrength: readonly [number, number, number, number] = [
      windSnapshot.direction[0],
      0,
      windSnapshot.direction[1],
      windSpeed > 1e-4 ? windSnapshot.maxDisplacement : 0
    ];

    const batchItems: DeformationBatchItem[] = [];
    for (const rec of runtime.records) {
      if (rec.uploadedRevision !== rec.source.revision) {
        this.device.queue.writeBuffer(
          rec.boneMatrices,
          0,
          rec.source.boneMatrices.buffer,
          rec.source.boneMatrices.byteOffset,
          rec.source.boneMatrices.byteLength
        );
        rec.uploadedRevision = rec.source.revision;
      }
      batchItems.push({
        id: rec.source.id,
        vertexCount: rec.source.vertexCount,
        baseVertices: rec.baseVertices,
        skinData: rec.skinData,
        boneMatrices: rec.boneMatrices,
        morphDeltas: rec.morphDeltas,
        morphWeights: rec.source.morphWeights,
        worldMatrix: rec.source.worldMatrix,
        windDirectionAndStrength: windDirStrength,
        timeSeconds,
        enableSkinning: rec.source.enableSkinning,
        enableMorph: rec.source.enableMorph,
        enableWind: rec.source.enableWind === true && windDirStrength[3] > 1e-5,
        indexOffset: rec.indexOffset,
        indexCount: rec.source.visible === false ? 0 : rec.indexCount,
        material: rec.source.material,
        baseColor: rec.source.baseColor,
        alpha: rec.source.alpha,
        metallic: rec.source.metallic,
        roughness: rec.source.roughness,
        ior: rec.source.ior,
        ao: rec.source.ao ?? 1.0,
        emissive: rec.source.emissive,
        alphaTested: rec.source.alphaTested,
        alphaCutoff: rec.source.alphaCutoff,
        castsShadow: rec.source.castsShadow !== false && rec.source.visible !== false,
        doubleSided: rec.source.doubleSided === true
      });
    }

    runtime.lastFrame = this.deformationPass.encodeBatch(encoder, batchItems, runtime.indicesBuffer!);
    return runtime.lastFrame;
  }

  private uploadSceneDeformations(
    defs: readonly SceneDeformation[],
    topologyRevision: number
  ): SceneDeformationRuntime {
    const accounting = this.graphics.resource_accounting;
    let totalIndices = 0;
    for (const d of defs) {
      totalIndices += d.indices.length;
    }
    const mergedIndices = new Uint32Array(Math.max(3, totalIndices));
    const records: UploadedSceneDeformation[] = [];
    let indexOffset = 0;

    for (const d of defs) {
      const normalizedBase = normalizeDeformBaseVertices64B(d.baseVertices, d.vertexCount);
      const baseBytes = Math.max(DEFORM_BASE_VERTEX_STRIDE_BYTES, normalizedBase.byteLength);
      const skinBytes = Math.max(DEFORM_SKIN_STRIDE_BYTES, d.skinData.byteLength);
      const boneBytes = Math.max(64, d.boneMatrices.byteLength);
      const morphBytes = Math.max(16, d.morphDeltas.byteLength);

      const baseVertices = this.device.createBuffer({
        label: `GpuWorld/deform-base-${d.id}`,
        size: baseBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const skinData = this.device.createBuffer({
        label: `GpuWorld/deform-skin-${d.id}`,
        size: skinBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const boneMatrices = this.device.createBuffer({
        label: `GpuWorld/deform-bones-${d.id}`,
        size: boneBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const morphDeltas = this.device.createBuffer({
        label: `GpuWorld/deform-morph-${d.id}`,
        size: morphBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.device.queue.writeBuffer(
        baseVertices,
        0,
        normalizedBase.buffer,
        normalizedBase.byteOffset,
        normalizedBase.byteLength
      );
      this.device.queue.writeBuffer(skinData, 0, d.skinData);
      this.device.queue.writeBuffer(
        boneMatrices,
        0,
        d.boneMatrices.buffer,
        d.boneMatrices.byteOffset,
        d.boneMatrices.byteLength
      );
      this.device.queue.writeBuffer(
        morphDeltas,
        0,
        d.morphDeltas.buffer,
        d.morphDeltas.byteOffset,
        d.morphDeltas.byteLength
      );
      accounting.trackBuffer(baseVertices, "GpuWorld/Deformation", "resident");
      accounting.trackBuffer(skinData, "GpuWorld/Deformation", "resident");
      accounting.trackBuffer(boneMatrices, "GpuWorld/Deformation", "resident");
      accounting.trackBuffer(morphDeltas, "GpuWorld/Deformation", "resident");

      mergedIndices.set(d.indices, indexOffset);
      records.push({
        source: d,
        baseVertices,
        skinData,
        boneMatrices,
        morphDeltas,
        indexOffset,
        indexCount: d.indices.length,
        uploadedRevision: d.revision
      });
      indexOffset += d.indices.length;
    }

    const indicesBuffer = this.device.createBuffer({
      label: "GpuWorld/deform-indices",
      size: mergedIndices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.device.queue.writeBuffer(indicesBuffer, 0, mergedIndices);
    accounting.trackBuffer(indicesBuffer, "GpuWorld/Deformation", "resident");

    return {
      topologyRevision,
      indicesBuffer,
      records,
      lastFrame: null
    };
  }

  private destroySceneDeformations(state: SceneWorldState): void {
    const rt = state.deformations;
    if (rt === null) {
      return;
    }
    const accounting = this.graphics.resource_accounting;
    for (const rec of rt.records) {
      for (const buf of [rec.baseVertices, rec.skinData, rec.boneMatrices, rec.morphDeltas]) {
        accounting.destroyedPhysical(buf);
        buf.destroy();
      }
    }
    if (rt.indicesBuffer !== null) {
      accounting.destroyedPhysical(rt.indicesBuffer);
      rt.indicesBuffer.destroy();
    }
    state.deformations = null;
    const anyRemainingDeformations = Array.from(this.scenes.values()).some((s) => s.deformations !== null);
    if (!anyRemainingDeformations) {
      this.deformedGeometryPass?.releaseCachedMaterialTextures();
    }
  }

  /** Authoritative runtime snapshot using live `RuntimePipelineAudit` introspection (zero hardcoded booleans). */
  productionSnapshot(): GpuWorldProductionSnapshot {
    const runtimeAudit = snapshotRuntimePipelineAudit(this.device);
    return Object.freeze({
      abiVersion: CORE8_WORLD_ABI_VERSION,
      publicationEpoch: this.publicationEpoch,
      instanceCount: this.lastRuntime?.instanceCount ?? 0,
      materialCount: this.lastRuntime?.materials.length ?? 0,
      lightCount: this.lastLightCount,
      deformedInstanceCount: this.lastDeformedCount,
      hasRealVirtualGeometry: this.lastRuntime?.virtualGeometry != null,
      hasCore8SpatialQuery: this.lastQuerySnapshot?.query?.canEncodeCoreMeta() === true,
      maxObservedStorageBuffersPerStage: runtimeAudit.maxObservedStorageBuffersPerStage,
      core8Compliant: runtimeAudit.core8Compliant,
      fragmentUavFree: runtimeAudit.fragmentUavFree,
      hardwareEarlyZPreserved: runtimeAudit.hardwareEarlyZPreserved,
      auditedPipelineCount: runtimeAudit.pipelineCount,
      sharedWorkspace: this.lastWorkspaceEvidence,
      runtimeAudit
    });
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const state of this.scenes.values()) {
      state.query?.retire(Promise.resolve());
      state.incident?.destroy();
      this.destroySceneDeformations(state);
    }
    this.scenes.clear();
    this.deformationPass?.destroy();
    this.deformationPass = null;
    this.deformedGeometryPass?.destroy();
    this.deformedGeometryPass = null;
    this.lastRuntime = null;
    this.lastSceneBindings = null;
    this.lastQuerySnapshot = null;
    this.lastWorkspaceEvidence = null;
  }
}
