import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import type { GlobalWindField } from "./foliage/GlobalWindField.js";
import type { FoliageWindSnapshot } from "./foliage/WindState.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GeometryPageStreamingRuntimeV1 } from "../gpu/GeometryPageStreamingRuntime.js";
import type { GpuVramGroupReservation } from "../gpu/GpuVramGovernor.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { ResourceHandle } from "../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../gpu/VirtualGeometryResidency.js";
import { packInstanceSwOmmTable, type SparseOpacityMicromapN3 } from "../geometry/SparseOpacityMicromap.js";
import { PipelineCompilationQueue } from "../gpu/PipelineCompilationQueue.js";
import {
  WORLD_QUERY_DEFAULT_BYTES,
  GiSceneLease,
  type GiSceneGeometrySupport,
  type GiSceneGeneration
} from "./gi/GiSceneLease.js";
import { GiSceneMaterials } from "./gi/GiSceneMaterials.js";
import { GiInlineShadowAlphaBatch } from "./gi/GiInlineShadowAlphaBatch.js";
import { GI_SCENE_HIT_BYTES } from "../shaders/gi/gi_scene_query.js";
import type { GiSceneQuery } from "./gi/GiSceneQuery.js";
import { requestWorldVolumes, buildWorldVolumeWords } from "./WorldOpticalVolumes.js";

export interface WorldOpticalVolumePublication {
  readonly buffer: GPUBuffer;
  readonly serial: number;
}
interface OwnedWorldOpticalVolume extends WorldOpticalVolumePublication {
  readonly key: string;
  readonly handle: ResourceHandle | null;
}
const WORLD_MATERIAL_ENTRIES = 98304;
const WORLD_MATERIAL_BYTES = 10 * 1024 * 1024;
/** Near-region streaming priority only: does not limit physical query support. */
export const WORLD_SCENE_QUERY_HALF_EXTENT = 42;

export interface ActiveCoverageMaterials {
  readonly materials: GiSceneMaterials;
  readonly revision: number;
  readonly identity: number;
  readonly acquireVtQueryFeedback: (command: GPUCommandContext) => GPUBuffer | undefined;
}

export interface ActiveWorldMaterials {
  readonly materials: GiSceneMaterials;
  readonly revision: number;
  readonly contentRevision: number;
  readonly identity: number;
  readonly acquireVtQueryFeedback: (command: GPUCommandContext) => GPUBuffer | undefined;
}

export interface WorldSceneQueryDemand {
  /** Finite segment visibility, including real coverage/optics where required. */
  readonly visibility: boolean;
  /** Inline closest-surface queries. */
  readonly surface: boolean;
  /** Independent exact batched traces, only when actually consumed. */
  readonly standalone: boolean;
  /** Required material evaluation, independent of an effect name. */
  readonly materials: "none" | "coverage" | "full";
  /** Exact secondary source interface/lobe evaluation, when actually consumed. */
  readonly sourceOptics?: boolean;
  /** Actual world probe geometry occupancy from eligible retained exact triangles. */
  readonly surfaceVoxelization?: boolean;
  /** Resource envelope for exact retained pages and explicit missing geometry. */
  readonly maxQueryBytes?: number;
}

/** Requested route semantics and actual retained evaluation state are the two
 * distinct lifetimes; the evaluator and its native resource lease publish as one. */
interface QueryMaterialRequest {
  readonly identity: number;
  readonly revision: number;
  readonly contentRevision: number;
  readonly mode: "coverage" | "full";
  readonly sourceOptics: boolean;
  readonly opticsRevision: number;
}
interface QueryMaterialPublication extends QueryMaterialRequest {
  readonly owner: GiSceneMaterials;
  readonly lease: { release(): void };
}
function sameMaterialSource(a: QueryMaterialRequest, b: QueryMaterialRequest): boolean {
  return a.identity === b.identity && a.revision === b.revision;
}
function sameMaterialRoute(a: QueryMaterialRequest, b: QueryMaterialRequest): boolean {
  return sameMaterialSource(a,b) && a.mode === b.mode &&
    a.sourceOptics === b.sourceOptics && a.opticsRevision === b.opticsRevision;
}

export interface WorldSceneQueryEpochs {
  /** Active lease generation serial (`0` before first generation publishes). */
  readonly leaseSerial: number;
  /** GpuScene content revision captured by the active generation's source snapshot (`-1` when absent). */
  readonly geometryRevision: number;
  /** Deterministic address-epoch fingerprint of all retained product leases (`0` when absent). */
  readonly addressEpoch: number;
  /** Active Native material owner identity backing optics & materials (`-1` when absent). */
  readonly opticsIdentity: number;
  /** Active Native material publication revision backing optics & materials (`0` when absent). */
  readonly opticsRevision: number;
  /** Monotonic optics synchronization epoch bound into Core8 metadata (`0` when absent). */
  readonly opticsEpoch: number;
  /** Ordinal SW-OMM generation serial matching `leaseSerial` (`-1` when absent). */
  readonly ommSerial: number;
}

export type WorldSceneQueryUnreadyReason =
  | "none"
  | "uninitialized"
  | "building"
  | "no-inline-cache"
  | "stale-epoch"
  | "retired";

export interface WorldSceneQuerySnapshot {
  readonly owner: WorldSceneQuery;
  readonly command: GPUCommandContext;
  readonly frameSerial: number;
  readonly demand: WorldSceneQueryDemand;
  /** Published geometry lease generation (`null` when unready or any retained lease became invalid). */
  readonly generation: GiSceneGeneration | null;
  /** Active scene query when `generation` has valid leases for this command. */
  readonly query: GiSceneQuery | null;
  /** Inline CWBVH-8 query ONLY when `query.shadowInlineReady && query.canEncodeCoreMeta(...) && epochsConsistent`. */
  readonly inlineQuery: GiSceneQuery | null;
  /** Same scene generation; merged physical visibility supports all resident banks. */
  readonly transportVisibilityQuery: GiSceneQuery | null;
  /** Same-generation shadow optics buffer bound into `inlineQuery`. */
  readonly shadowOpticsBuffer: GPUBuffer | null;
  readonly hasTransparentCasters: boolean;
  /** Actual current Native source closure has no unscattered straight transmission atom. */
  readonly directionChangingTransparentCasters: boolean;
  readonly hasAlphaOmmCasters: boolean;
  /** Same-generation Native coverage materials for Core8 alpha continuation (`null` when absent or out-of-epoch). */
  readonly coverageMaterials: ActiveCoverageMaterials | null;
  /** Same-generation full Native hit materials for closest-surface consumers (`null` when not built or out-of-epoch). */
  readonly fullMaterials: ActiveWorldMaterials | null;
  /** Actual current solid component identity. Unavailable rows/whole absent
   * publication are Unknown, never a material-slot or slab fallback. */
  readonly opticalVolumes: WorldOpticalVolumePublication | null;
  /** Query execution available, NOT proof that every requested ray resolved. */
  readonly ready: boolean;
  readonly support: (GiSceneGeometrySupport & { readonly pendingInstanceCount:number }) | null;
  readonly windQualification: {readonly revision:number;readonly activeMaxDisplacement:number;readonly sourceAttributesReady:boolean}|null;
  readonly inlineReady: boolean;
  /** Exact standalone query pipelines ready for the same retained source. */
  readonly standaloneReady: boolean;
  readonly unreadyReason: WorldSceneQueryUnreadyReason;
  /** Actual failing qualifier; never substitutes a readiness boolean for current input identity. */
  readonly qualificationFailure?: "lease-invalid" | "instance-source-stale" | `instance-source-stale:${string}` | "ordinal-omm-unaligned" | "inline-cache-unavailable" | "product-generation-mismatch" | "wind-publication-unavailable";
  readonly epochs: WorldSceneQueryEpochs;
  readonly epochsConsistent: boolean;
}

export function hasActiveWorldSceneQueryConsumer(demand: WorldSceneQueryDemand): boolean {
  return demand.visibility || demand.surface || demand.standalone || demand.surfaceVoxelization === true;
}

/** Combine the actual observers of one scene before any query work is encoded.
 * The maximum resource envelope is shared, never summed per view. An omitted
 * envelope uses the normal scene budget only for an active observer.
 */
export function mergeWorldSceneQueryDemands(
  demands: readonly WorldSceneQueryDemand[]
): WorldSceneQueryDemand {
  let visibility = false, surface = false, standalone = false, sourceOptics = false, surfaceVoxelization = false;
  let materials: WorldSceneQueryDemand["materials"] = "none";
  let maxQueryBytes = 0;
  for (const demand of demands) {
    if (!hasActiveWorldSceneQueryConsumer(demand)) continue;
    visibility ||= demand.visibility;
    surface ||= demand.surface;
    standalone ||= demand.standalone;
    sourceOptics ||= demand.sourceOptics === true;
    surfaceVoxelization ||= demand.surfaceVoxelization === true;
    if (demand.materials === "full" || (materials === "none" && demand.materials === "coverage")) {
      materials = demand.materials;
    }
    maxQueryBytes = Math.max(maxQueryBytes, demand.maxQueryBytes ?? WORLD_QUERY_DEFAULT_BYTES);
  }
  if (sourceOptics) materials = "full";
  return Object.freeze({ visibility, surface, standalone, materials, sourceOptics, surfaceVoxelization, maxQueryBytes });
}

/**
 * Scene-owned exact geometry query and retained material/coverage publication.
 * Owns a single acceleration structure, ordinal SW-OMM, and current material optics.
 * Actual visibility/closest-surface consumers request the capabilities they need.
 * No independent transport scene, field or camera-dependent query truth.
 *
 * With no query consumer, the renderer does not instantiate this owner.
 * - Publishes ONE frozen `WorldSceneQuerySnapshot` at frame start before any pass encodes, so
 *   every consumer on the command sees identical `geometry / optics / addresses` epochs.
 * - Never exposes stale/invalidated leases or uncacheable queries as ready.
 */
export class WorldSceneQuery {
  private lease: GiSceneLease | null = null;
  private ordinalOmmBuffer: GPUBuffer | null = null;
  private ordinalOmmHandle: ResourceHandle | null = null;
  private ordinalOmmSource: ReadonlyMap<number, SparseOpacityMicromapN3> | null = null;
  private ordinalOmmCoveredOrdinals: ReadonlySet<number> | null = null;
  private ordinalOmmSerial = -1;
  private ordinalOmmEpoch = 0;

  private lastOpticsBuffer: GPUBuffer | null = null;
  private lastOpticsIdentity = -1;
  private lastOpticsRevision = 0;
  private opticsEpoch = 0;

  private inlineAlphaBatch: GiInlineShadowAlphaBatch | null = null;
  private inlineAlphaPending: Promise<void> | null = null;
  private inlineAlphaProfile="";
  private inlineAlphaDemand = false;
  private materialPublication: QueryMaterialPublication | null = null;
  private volumePublication: OwnedWorldOpticalVolume | null = null;
  private volumeRequest: string | null = null;
  private volumePending: Promise<void> | null = null;
  private requestedMaterials: QueryMaterialRequest | null = null;
  private materialsPending: Promise<void> | null = null;
  private queryDemandPending: Promise<void> | null = null;
  private releaseQueryDemand: (() => void) | null = null;

  private frameSerial = 0;
  private lastSnapshot: WorldSceneQuerySnapshot | null = null;
  private lastFence: Promise<void> = Promise.resolve();
  private readonly pendingRetire: (() => Promise<void> | void)[] = [];
  private retirement: Promise<void> = Promise.resolve();
  private failure: unknown;
  private stopped = false;

  constructor(
    private readonly graphics: GraphicsContext,
    private readonly streaming: () => GeometryPageStreamingRuntimeV1 | undefined
  ) {
    const weak = new WeakRef(this);
    void graphics.device.lost.then(() => weak.deref()?.retire(Promise.resolve()));
  }

  get retired(): boolean {
    return this.stopped;
  }

  get generation(): GiSceneGeneration | null {
    return this.stopped ? null : (this.lease?.generation ?? null);
  }

  /** Latest frozen same-frame snapshot published by `prepare` (or `null` before first frame). */
  get currentSnapshot(): WorldSceneQuerySnapshot | null {
    return this.stopped ? null : this.lastSnapshot;
  }

  /** Active inline CWBVH-8 query when live, leases valid, and Core8-compatible. */
  get activeInlineQuery(): GiSceneQuery | null {
    // No consumer may escape the command-local qualification by looking
    // directly at the retained resource owner.
    const snapshot = this.lastSnapshot;
    if (
      this.stopped ||
      snapshot === null ||
      (snapshot.command.closed && !snapshot.command.wasSubmitted) ||
      !snapshot.ready ||
      snapshot.generation !== this.lease?.generation ||
      snapshot.inlineQuery === null ||
      !snapshot.inlineQuery.leasesValid
    ) {
      return null;
    }
    return snapshot.inlineQuery;
  }

  get materials(): GiSceneMaterials | null {
    return this.stopped ? null : (this.materialPublication?.owner ?? null);
  }

  get byteLength(): number {
    if (this.stopped) {
      return 0;
    }
    return (
      (this.lease?.generation?.query.byteLength ?? 0) +
      (this.materialPublication?.owner.byteLength ?? 0) +
      (this.inlineAlphaBatch?.ownedBytes ?? 0) +
      (this.ordinalOmmBuffer?.size ?? 0) + (this.volumePublication?.buffer.size ?? 0)
    );
  }

  private ensureInlineAlphaBatch(
    wanted: number,
    coverage: ActiveCoverageMaterials,
    query: GiSceneQuery,
    reservation?: GpuVramGroupReservation
  ): GiInlineShadowAlphaBatch | null {
    if (this.stopped || !this.inlineAlphaDemand || !Number.isSafeInteger(wanted) || wanted < 1) {
      return null;
    }
    const device = this.graphics.device;
    const limit = Math.min(
      coverage.materials.capacity,
      Math.floor(
        Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) /
          GI_SCENE_HIT_BYTES
      ),
      device.limits.maxComputeWorkgroupsPerDimension * 32
    );
    const capacity = Math.min(Math.ceil(wanted / 64) * 64, Math.floor(limit / 64) * 64);
    if (capacity < 64) {
      return null;
    }
    const withWpo = query.hasWindGeometry;
    const partial = query.hasMissingSubtrees;
    const bankCount=query.residentBankCount;
    const profile = `${withWpo}/${partial}/${bankCount}`;
    if (profile !== this.inlineAlphaProfile) {
      return null;
    }
    const previous = this.inlineAlphaBatch;
    const sameProfile = previous !== null && previous.withWpo === withWpo && previous.partial === partial && previous.bankCount===bankCount;
    if ((!sameProfile || previous!.capacity < capacity) && this.inlineAlphaPending === null) {
      const governor = this.graphics.vram_governor;
      const bytes = GiInlineShadowAlphaBatch.allocationBytes(device, capacity);
      const heldSlice = reservation?.remainingFor("secondary-alpha") ?? 0;
      if (bytes > heldSlice + governor.transportAvailableBytes) {
        return sameProfile && previous!.valid && previous!.capacity <= coverage.materials.capacity
          ? previous
          : null;
      }
      const createBatch = () =>
        GiInlineShadowAlphaBatch.create(
          device,
          capacity,
          this.graphics.resource_accounting,
          withWpo,
          partial,
          bankCount
        );
      const pendingBatch =
        reservation && heldSlice > 0
          ? reservation.claim("secondary-alpha", bytes, createBatch)
          : governor.createTransportOwner(bytes, createBatch);
      const task = pendingBatch
        .then(
          (created) => {
            if (this.stopped || !this.inlineAlphaDemand || this.inlineAlphaProfile !== profile) {
              void created.retire();
              return;
            }
            const old = this.inlineAlphaBatch;
            this.inlineAlphaBatch = created;
            if (old !== null) {
              this.scheduleRetire(() => old.retire());
            }
          },
          (error) => {
            this.failure = error;
          }
        )
        .finally(() => {
          if (this.inlineAlphaPending === task) {
            this.inlineAlphaPending = null;
          }
        });
      this.inlineAlphaPending = task;
    }
    return sameProfile && previous!.valid && previous!.capacity <= coverage.materials.capacity
      ? previous
      : null;
  }

  private resolveActiveCoverageMaterials(command: GPUCommandContext): ActiveCoverageMaterials | null {
    const publication = this.materialPublication, requested = this.requestedMaterials;
    if (this.stopped || publication === null || requested === null ||
        !sameMaterialSource(publication, requested) || !publication.owner.hasCoverage ||
        !publication.owner.lease.valid || !publication.owner.lease.isCurrent(command)) return null;
    const materials = publication.owner;
    const virtualTextures = this.graphics.texture_residency.virtualTextures;
    if (materials.coverageVirtual && (this.releaseQueryDemand === null || virtualTextures === null)) return null;
    return {
      materials,
      revision: publication.revision,
      identity: publication.identity,
      acquireVtQueryFeedback: (frameCommand: GPUCommandContext): GPUBuffer | undefined => {
        if (!materials.coverageVirtual || virtualTextures === null) return undefined;
        try { return virtualTextures.beginQueryFeedback(frameCommand); } catch { return undefined; }
      }
    };
  }

  private resolveActiveFullMaterials(command: GPUCommandContext): ActiveWorldMaterials | null {
    const publication = this.materialPublication, requested = this.requestedMaterials;
    if (this.stopped || publication === null || requested?.mode !== "full" ||
        !sameMaterialRoute(publication, requested) ||
        !publication.owner.lease.valid || !publication.owner.lease.isCurrent(command)) return null;
    const materials = publication.owner;
    const virtualTextures = this.graphics.texture_residency.virtualTextures;
    if ((materials.virtual || materials.secondaryVirtual) &&
        (this.releaseQueryDemand === null || virtualTextures === null)) return null;
    return {
      materials,
      revision: publication.revision,
      contentRevision: publication.contentRevision,
      identity: publication.identity,
      acquireVtQueryFeedback: (frameCommand: GPUCommandContext): GPUBuffer | undefined => {
        if ((!materials.virtual && !materials.secondaryVirtual) || virtualTextures === null) return undefined;
        try { return virtualTextures.beginQueryFeedback(frameCommand); } catch { return undefined; }
      }
    };
  }

  private scheduleRetire(fn: () => Promise<void> | void): void {
    this.pendingRetire.push(fn);
  }

  private drainRetire(fence: Promise<void>): void {
    if (this.pendingRetire.length === 0) {
      return;
    }
    const batch = this.pendingRetire.splice(0, this.pendingRetire.length);
    void fence
      .catch(() => undefined)
      .then(async () => {
        for (const fn of batch) {
          await fn();
        }
      })
      .finally(() => {
        this.graphics.vram_governor?.notifyBudgetRecovery();
      });
  }

  private retireMaterialPublication(publication: QueryMaterialPublication): void {
    this.scheduleRetire(async () => {
      await publication.owner.retire();
      publication.lease.release();
    });
  }

  private materialFeedbackNeeded(): boolean {
    const publication = this.materialPublication, requested = this.requestedMaterials;
    if (publication === null || requested === null || !sameMaterialSource(publication, requested)) return false;
    return publication.owner.coverageVirtual ||
      (publication.mode === "full" && requested.mode === "full" &&
       (publication.owner.virtual || publication.owner.secondaryVirtual));
  }

  private syncMaterialFeedback(): void {
    if (!this.materialFeedbackNeeded()) {
      if (this.releaseQueryDemand !== null) {
        const release = this.releaseQueryDemand;
        this.releaseQueryDemand = null;
        this.scheduleRetire(release);
      }
      return;
    }
    const virtualTextures = this.graphics.texture_residency.virtualTextures;
    if (virtualTextures === null) {
      throw new Error("WorldSceneQuery materials require the VT residency owner");
    }
    if (this.releaseQueryDemand !== null || this.queryDemandPending !== null) return;
    this.queryDemandPending = virtualTextures.enableQueryFeedback().then(
      () => {
        if (!this.stopped && this.materialFeedbackNeeded() &&
            virtualTextures === this.graphics.texture_residency.virtualTextures) {
          this.releaseQueryDemand = virtualTextures.retainQueryDemand();
        }
      },
      error => {
        if (!this.stopped && this.materialFeedbackNeeded()) this.failure = error;
      }
    ).finally(() => { this.queryDemandPending = null; });
  }

  private syncMaterials(
    command: GPUCommandContext,
    runtime: GpuRenderWorldRuntime,
    requestedMode: WorldSceneQueryDemand["materials"],
    pipelineDependencies?: readonly number[],
    needSourceOptics=false
  ): void {
    const native = runtime.nativeMaterials;
    const revision = native?.queryMaterialRevision ?? 0;
    const desired = native === null || native === undefined || revision === 0 ||
      requestedMode === "none" || (requestedMode === "coverage" && !native.hasMask)
      ? null
      : {
          identity: native.identity,
          revision,
          contentRevision: native.contentRevision ?? revision,
          mode: requestedMode,
          sourceOptics: requestedMode === "full" && needSourceOptics,
          opticsRevision: requestedMode === "full" && needSourceOptics ? native.opticsRevision : -1
        } satisfies QueryMaterialRequest;
    this.requestedMaterials = desired;
    let publication = this.materialPublication;
    if (publication !== null && (desired === null || !sameMaterialSource(publication, desired))) {
      this.materialPublication = null;
      this.retireMaterialPublication(publication);
      publication = null;
    }
    this.syncMaterialFeedback();
    if (desired === null) return;

    if (publication !== null && sameMaterialRoute(publication, desired) &&
        publication.owner.lease.valid && publication.owner.lease.isCurrent(command)) {
      if (publication.contentRevision !== desired.contentRevision) {
        this.materialPublication = { ...publication, contentRevision: desired.contentRevision };
      }
      return;
    }

    // Only one asynchronous candidate can own new route resources. While the
    // candidate builds, a still-current publication may serve coverage, never
    // a missing full evaluator. Replacing a route also releases unused data.
    if (this.materialsPending !== null || native === null || native === undefined) return;
    const coverageOnly = desired.mode === "coverage";
    const governor = this.graphics.vram_governor;
    const materialBytes = Math.min(WORLD_MATERIAL_BYTES * (desired.sourceOptics ? 2 : 1), governor.transportAvailableBytes);
    if (materialBytes < WORLD_MATERIAL_ENTRIES * 12) return;
    const lease = native.retainGiResources(command);
    let sources: ReturnType<typeof native.buildGiMaterialSources>;
    let secondarySources: typeof sources | undefined;
    try {
      sources = native.buildGiMaterialSources(lease, coverageOnly);
      if (desired.sourceOptics) secondarySources = native.buildGiMaterialSources(lease, false, true);
    } catch (error) {
      lease.release();
      throw error;
    }
    const queue = PipelineCompilationQueue.forDevice(this.graphics.device);
    const task = queue.withScope(
      {
        caller: "WorldSceneQuery.syncMaterials",
        phase: "gi-world",
        dependencies: pipelineDependencies
      },
      () => governor.createTransportOwner(materialBytes, () => GiSceneMaterials.create(
        this.graphics.device, lease, sources, WORLD_MATERIAL_ENTRIES, materialBytes,
        this.graphics.resource_accounting, coverageOnly, secondarySources
      ))
    ).then(async materials => {
      const current = this.requestedMaterials;
      // An abandoned command, obsolete publication or changed request never
      // promotes its independently compiled evaluator into the current world.
      if (this.stopped || current === null || !sameMaterialRoute(current, desired) ||
          !lease.valid || (coverageOnly && !materials.hasCoverage)) {
        await materials.retire();
        lease.release();
        return;
      }
      const previous = this.materialPublication;
      this.materialPublication = { ...current, owner: materials, lease };
      if (previous !== null) this.retireMaterialPublication(previous);
    }, error => {
      lease.release();
      const current = this.requestedMaterials;
      if (!this.stopped && current !== null && sameMaterialRoute(current, desired)) this.failure = error;
    }).finally(() => {
      if (this.materialsPending === task) this.materialsPending = null;
    });
    this.materialsPending = task;
  }

  private destroyVolumes(publication:OwnedWorldOpticalVolume):void {
    if(publication.handle!==null)this.graphics.resource_accounting?.destroyed(publication.handle);
    publication.buffer.destroy();
  }

  /** Only current scene-owned real source topology is published. Expensive
   * source decoding happens once per demanded Product asset, asynchronously.
   * Dynamic affine motion does not change the immutable connected shell ID. */
  private syncVolumes(runtime:GpuRenderWorldRuntime,generation:GiSceneGeneration,wanted:boolean):WorldOpticalVolumePublication|null {
    const request=wanted?requestWorldVolumes(this.graphics.gpu_scene,runtime,generation):null;
    this.volumeRequest=request?.key??null;
    const previous=this.volumePublication;
    if(previous!==null&&previous.key!==this.volumeRequest){
      this.volumePublication=null;
      this.scheduleRetire(()=>this.destroyVolumes(previous));
    }
    if(request===null)return null;
    if(this.volumePublication!==null)return this.volumePublication;
    if(this.volumePending!==null)return null;
    const device=this.graphics.device;
    const task=buildWorldVolumeWords(request).then(words=>{
      if(this.stopped||this.volumeRequest!==request.key)return;
      const bytes=words.byteLength;
      if(bytes>Math.min(device.limits.maxBufferSize,device.limits.maxStorageBufferBindingSize)||
         bytes>this.graphics.vram_governor.transportAvailableBytes)return;
      const buffer=device.createBuffer({label:"World optical component identity",size:bytes,
        usage:GPUBufferUsage.STORAGE,mappedAtCreation:true});
      new Uint32Array(buffer.getMappedRange()).set(words);
      buffer.unmap();
      const handle=this.graphics.resource_accounting?.created({
        kind:"buffer",label:buffer.label,owner:"WorldSceneQuery",category:"resident",bytes
      },buffer)??null;
      this.volumePublication={key:request.key,serial:request.serial,buffer,handle};
    }).catch(()=>{/* unsupported source or allocation remains explicitly unknown */}).finally(()=>{
      if(this.volumePending===task)this.volumePending=null;
    });
    this.volumePending=task;
    return null;
  }

  /**
   * Synchronizes per-instance N=3 SW-OMM & transparent shadow optics onto the active `GiSceneQuery`.
   * Remaps `GpuScene` physical instance slots (`swOmmBySlot`) into compacted `GiSceneLease` ordinal
   * space (`0..source.count - 1`) and validates `(productTableSlot, productGeneration, geometryIndex)`
   * against `generation.source.geometryKeys` so cross-generation OMMs are strictly rejected.
   */
  private syncShadowResources(options: {
    // Supplied only after the actual current-generation and support gates in prepare.
    readonly qualifiedCurrentCommand?: GPUCommandContext;
    readonly swOmmBySlot?: ReadonlyMap<number, SparseOpacityMicromapN3> | null;
    readonly optics?: GPUBuffer | null;
    readonly hasTransparentCasters?: boolean;
    readonly opticsIdentity?: number;
    readonly opticsRevision?: number;
  }): void {
    const generation = this.lease?.generation ?? null;
    const query = generation?.query ?? null;
    if (query === null) {
      return;
    }
    // Ordinal OMM provenance belongs to the current geometry generation, not to the
    // optional inline triangle cache. A valid coarse/non-inline query must never
    // withhold its actual input publication and then diagnose its own epoch as stale.
    const swOmmBySlot = options.swOmmBySlot ?? null;
    if (swOmmBySlot !== null && swOmmBySlot.size > 0) {
      if (this.ordinalOmmSource !== swOmmBySlot || this.ordinalOmmSerial !== generation!.serial) {
        const prev = this.ordinalOmmBuffer;
        const prevHandle = this.ordinalOmmHandle;
        this.ordinalOmmBuffer = null;
        this.ordinalOmmHandle = null;
        this.ordinalOmmCoveredOrdinals = null;
        this.ordinalOmmSource = swOmmBySlot;
        this.ordinalOmmSerial = generation!.serial;
        this.ordinalOmmEpoch++;
        if (prev !== null) {
          this.scheduleRetire(() => {
            if (prevHandle !== null) {
              this.graphics.resource_accounting?.destroyed(prevHandle);
            }
            prev.destroy();
          });
        }
        const ordinalOmms = new Map<number, SparseOpacityMicromapN3>();
        const physSlots = generation!.source.physicalSlots;
        const geomKeys = generation!.source.geometryKeys;
        for (let ord = 0; ord < physSlots.length; ord++) {
          const omm = swOmmBySlot.get(physSlots[ord]!);
          if (omm === undefined || omm.packedWords.length === 0) continue;
          const binding = omm.binding;
          // All accepted production instance maps are stamped by ScenePublication.
          // Absence or a partial/mismatched stamp is no authoritative coverage.
          if (binding === undefined || ord * 3 + 2 >= geomKeys.length ||
              binding.productTableSlot !== geomKeys[ord * 3] ||
              binding.productGeneration !== geomKeys[ord * 3 + 1] ||
              binding.geometryIndex !== geomKeys[ord * 3 + 2]) continue;
          ordinalOmms.set(ord, omm);
        }
        const packed = packInstanceSwOmmTable(ordinalOmms);
        if (packed !== null) {
          const size = Math.max(16, packed.byteLength);
          const buf = this.graphics.device.createBuffer({
            label: "WorldSceneQuery/SW-OMM N=3 ordinal table",
            size,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
            mappedAtCreation: true
          });
          new Uint32Array(buf.getMappedRange()).set(packed);
          buf.unmap();
          this.ordinalOmmBuffer = buf;
          this.ordinalOmmCoveredOrdinals = new Set(ordinalOmms.keys());
          this.ordinalOmmHandle =
            this.graphics.resource_accounting?.created(
              {
                kind: "buffer",
                label: "WorldSceneQuery/SW-OMM N=3 ordinal table",
                owner: "WorldSceneQuery",
                category: "work-cache",
                bytes: size
              },
              buf
            ) ?? null;
        }
      }
    } else if (this.ordinalOmmSource !== null || this.ordinalOmmSerial !== -1 || this.ordinalOmmBuffer !== null) {
      const prev = this.ordinalOmmBuffer;
      const prevHandle = this.ordinalOmmHandle;
      this.ordinalOmmBuffer = null;
      this.ordinalOmmHandle = null;
      this.ordinalOmmCoveredOrdinals = null;
      this.ordinalOmmSource = null;
      this.ordinalOmmSerial = -1;
      this.ordinalOmmEpoch++;
      if (prev !== null) {
        this.scheduleRetire(() => {
          if (prevHandle !== null) {
            this.graphics.resource_accounting?.destroyed(prevHandle);
          }
          prev.destroy();
        });
      }
    }

    const nextOptics = options.optics ?? null;
    const nextIdentity = options.opticsIdentity ?? this.lastOpticsIdentity;
    const nextRevision = options.opticsRevision ?? this.lastOpticsRevision;
    if (
      nextOptics !== this.lastOpticsBuffer ||
      nextIdentity !== this.lastOpticsIdentity ||
      nextRevision !== this.lastOpticsRevision
    ) {
      this.lastOpticsBuffer = nextOptics;
      this.lastOpticsIdentity = nextIdentity;
      this.lastOpticsRevision = nextRevision;
      this.opticsEpoch++;
    }

    const activeOmmBuffer = this.ordinalOmmBuffer;
    let hasAlphaTestedGeometry = false;
    let hasAlphaTestedCasters = false;
    let hasUnbackedAlphaTestedCasters = false;
    const instFlags = generation?.source.instanceFlags;
    const physSlots = generation?.source.physicalSlots;
    const alphaReq = GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.AlphaTested;
    if (instFlags !== undefined && physSlots !== undefined) {
      for (let ord = 0; ord < instFlags.length; ord++) {
        const f = instFlags[ord]!;
        const geometryReq = GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.AlphaTested;
        if ((f & geometryReq) === geometryReq) hasAlphaTestedGeometry = true;
        if ((f & alphaReq) === alphaReq && (f & GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow) === 0) {
          hasAlphaTestedCasters = true;
          if (activeOmmBuffer === null) {
            hasUnbackedAlphaTestedCasters = true;
          }
          if (this.ordinalOmmBuffer !== null && !(this.ordinalOmmCoveredOrdinals?.has(ord) ?? false)) {
            hasUnbackedAlphaTestedCasters = true;
          }
        }
      }
    }

    query.setShadowResources({
      ommWords: activeOmmBuffer,
      optics: nextOptics,
      hasTransparentCasters: options.hasTransparentCasters === true,
      hasAlphaTestedGeometry,
      qualifiedZeroAlpha: options.qualifiedCurrentCommand !== undefined && generation !== null &&
        instFlags !== undefined && physSlots !== undefined && instFlags.length === generation.source.count &&
        physSlots.length === generation.source.count && !hasAlphaTestedGeometry
        ? { command: options.qualifiedCurrentCommand, source: generation.source } : undefined,
      hasAlphaTestedCasters,
      hasUnbackedAlphaTestedCasters,
      opticsEpoch: this.opticsEpoch,
      ommEpoch: this.ordinalOmmEpoch
    });
  }

  /**
   * Publish the scene acceleration and required material evaluation once per
   * command before all real consumers encode. A query-ready snapshot is not
   * a claim of complete ray or material coverage.
   */
  prepare(
    command: GPUCommandContext,
    input: {
      readonly runtime: GpuRenderWorldRuntime;
      readonly products: readonly VirtualGeometryResidency[];
      readonly priorityCenter: readonly [number, number, number];
      /** Extent of the union of active observer priority regions, not a ray domain. */
      readonly priorityHalfExtent?: number;
      readonly trailingTransactions: boolean;
      readonly demand: WorldSceneQueryDemand;
      readonly pipelineDependencies?: readonly number[];
      readonly windOwner?:GlobalWindField;
      readonly windSnapshot?:FoliageWindSnapshot;
    }
  ): WorldSceneQuerySnapshot {
    if (this.failure !== undefined) {
      const error = this.failure;
      this.failure = undefined;
      throw error;
    }
    const demand = mergeWorldSceneQueryDemands([input.demand]);
    if (this.stopped) throw new Error("Cannot prepare a retired world query");
    if (!hasActiveWorldSceneQueryConsumer(demand)) {
      throw new Error("Inactive scene must not prepare world query resources");
    }
    // All observations must be merged by the scene scheduler before this call.
    // No view can reopen or mutate the scene's immutable command publication.
    if (command.closed) throw new Error("Cannot prepare world query for a closed command");
    if (this.lastSnapshot !== null && !this.lastSnapshot.command.closed && this.lastSnapshot.command !== command) {
      throw new Error("Previous scene query command must submit or abort before preparing another");
    }
    if (this.lastSnapshot?.command === command) {
      throw new Error("WorldSceneQuery.prepare called twice for one scene command");
    }
    const device = this.graphics.device;
    const maxStorage = device.limits?.maxStorageBuffersPerShaderStage ?? 0;
    const serial = ++this.frameSerial;
    if (maxStorage < 8 || input.products.length === 0) {
      const snapshot = this.buildUnreadySnapshot(command, serial, demand, "uninitialized");
      this.lastSnapshot = snapshot;
      return snapshot;
    }

    // Strict Core-8 contract: standalone 12-storage-buffer trace path is retired.
    const needStandaloneTrace = false;
    if (this.lease === null) {
      this.lease = new GiSceneLease(device, this.graphics.gpu_scene, this.graphics.resource_accounting, this.streaming, {
        accountingOwner: "WorldSceneQuery",
        needStandaloneTrace
      });
    } else {
      this.lease.setNeedStandaloneTrace(needStandaloneTrace);
    }

    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
        this.drainRetire(fence);
      },
      aborted: () => {
        if (!this.stopped) {
          if (this.lastSnapshot?.command === command) {
            this.lastSnapshot = null;
          }
        }
      },
      failed: () => {
        if (this.lastSnapshot?.command === command) {
          this.lastSnapshot = null;
        }
      }
    });

    const native = input.runtime.nativeMaterials;
    const pub = native?.publication;
    const opticsIdentity = native?.identity ?? -1;
    const opticsRevision=native?.opticsRevision??0;
    // The instance snapshot itself validates the scene journal and all
    // ordinal, product-generation and lifetime identities before refreshing.
    // Do not scan the same journal here to guess whether it may refresh.
    this.lease.frame(command, serial, {
      world: input.runtime.instanceHandle,
      products: input.products,
      window: { center: input.priorityCenter, half: input.priorityHalfExtent ?? WORLD_SCENE_QUERY_HALF_EXTENT },
      trailingTransactions: input.trailingTransactions,
      surfaceVoxelization: demand.surfaceVoxelization === true,
      maxQueryBytes: demand.maxQueryBytes ?? WORLD_QUERY_DEFAULT_BYTES
    });

    this.syncMaterials(command, input.runtime, demand.materials, input.pipelineDependencies,demand.sourceOptics===true);

    const rawGeneration = this.lease.generation;

    if (rawGeneration === null) {
      const snap = this.buildUnreadySnapshot(command, serial, demand, "building", opticsIdentity, opticsRevision);
      this.lastSnapshot = snap;
      return snap;
    }

    // Never bind a generation whose retained product page leases were invalidated (e.g. during page/product swap).
    if (!this.lease.qualifiesGeneration(command,input.products)) {
      const snap = this.buildUnreadySnapshot(command, serial, demand, "stale-epoch", opticsIdentity, opticsRevision,
        !rawGeneration.query.leasesValid ? "lease-invalid" :
          !rawGeneration.source.isCurrent(command) ?
          `instance-source-stale:${rawGeneration.source.staleReason?.(command) ?? "unknown"};${this.lease.describeStaleSource?.(input.products, input.trailingTransactions) ?? "owner-detail-unavailable"}` : "product-generation-mismatch");
      this.lastSnapshot = snap;
      return snap;
    }

    const pendingInstanceCount = rawGeneration.source.pendingInstanceCount;
    const support = Object.freeze({
      ...rawGeneration.support,
      scope: pendingInstanceCount > 0 ? "partial-exact-assets" as const : rawGeneration.support.scope,
      pendingInstanceCount
    });
    // The TLAS contains every active source ordinal. Missing asset roots
    // carry the explicit Missing sentinel, and pending/invalid transforms
    // have conservative unbounded leaves. Traversal resolves only rays
    // whose actual intervals are supported, never turns missing into escape.
    // These facts qualify individual rays, not the whole frame.
    let activeWind:{revision:number;activeMaxDisplacement:number}|null=null;
    if(rawGeneration.query.hasWindGeometry){
      if(input.windOwner===undefined||input.windSnapshot===undefined){
        const snap=this.buildUnreadySnapshot(command,serial,demand,"building",opticsIdentity,opticsRevision,"wind-publication-unavailable");
        this.lastSnapshot=snap;return snap;
      }
      const plan=input.windOwner.peekPlan(input.windSnapshot);
      if(!Number.isFinite(plan.activeMaxDisplacement)||plan.activeMaxDisplacement<0||plan.activeMaxDisplacement>16){
        const snap=this.buildUnreadySnapshot(command,serial,demand,"building",opticsIdentity,opticsRevision,"wind-publication-unavailable");
        this.lastSnapshot=snap;return snap;
      }
      rawGeneration.query.registerWind(command,input.windOwner,input.windSnapshot);
      activeWind={revision:input.windSnapshot.revision,activeMaxDisplacement:plan.activeMaxDisplacement};
    }
    this.lease.observe(command);
    rawGeneration.transforms.encode(command);
    rawGeneration.query.ensureTopLevelBuilt(command);

    if (pub !== undefined) {
      this.syncShadowResources({
        qualifiedCurrentCommand: command,
        swOmmBySlot: input.runtime.swOmmBySlot,
        optics: pub.shadowOpticsBuffer,
        hasTransparentCasters: input.runtime.transparentShadowCasterCount>0,
        opticsIdentity,
        opticsRevision
      });
    } else {
      this.syncShadowResources({
        qualifiedCurrentCommand: command,
        swOmmBySlot: null,
        optics: null,
        hasTransparentCasters: false,
        opticsIdentity,
        opticsRevision
      });
    }

    const query = rawGeneration.query;
    const opticsBuf = pub?.shadowOpticsBuffer ?? null;
    const hasOmmInput = (input.runtime.swOmmBySlot?.size ?? 0) > 0;
    const ommAligned = !hasOmmInput || this.ordinalOmmSerial === rawGeneration.serial;
    const coreMetaCompatible = query.transportVisibilityReady && query.canEncodeCoreMeta(opticsBuf);
    const epochsConsistent = query.leasesValid && ommAligned;
    const transportVisibilityQuery = coreMetaCompatible && epochsConsistent ? query : null;
    const inlineQuery = query.shadowInlineReady ? transportVisibilityQuery : null;
    const unreadyReason: WorldSceneQueryUnreadyReason = !epochsConsistent
      ? "stale-epoch"
      : transportVisibilityQuery === null
        ? "no-inline-cache"
        : "none";

    const coverageMaterials = this.resolveActiveCoverageMaterials(command);
    this.inlineAlphaDemand = transportVisibilityQuery !== null &&
      ((demand.visibility && query.hasAlphaTestedShadowCasters) ||
       ((demand.surface || demand.standalone) && query.hasAlphaTestedGeometry));
    this.inlineAlphaProfile=this.inlineAlphaDemand&&transportVisibilityQuery!==null?`${transportVisibilityQuery.hasWindGeometry}/${transportVisibilityQuery.hasMissingSubtrees}/${transportVisibilityQuery.residentBankCount}`:"";
    if (this.inlineAlphaDemand && coverageMaterials !== null && transportVisibilityQuery !== null) {
      transportVisibilityQuery.registerInlineShadowAlpha(command, coverageMaterials,
        (wanted) => this.ensureInlineAlphaBatch(wanted, coverageMaterials,transportVisibilityQuery));
    } else if (!this.inlineAlphaDemand && this.inlineAlphaBatch !== null) {
      const stale = this.inlineAlphaBatch;
      this.inlineAlphaBatch = null;
      this.scheduleRetire(() => stale.retire());
    }
    const fullMaterials = this.resolveActiveFullMaterials(command);
    const opticalVolumes=this.syncVolumes(input.runtime,rawGeneration,
      demand.sourceOptics===true||(demand.visibility&&input.runtime.transparentShadowCasterCount>0));

    const epochs: WorldSceneQueryEpochs = Object.freeze({
      leaseSerial: rawGeneration.serial,
      geometryRevision: rawGeneration.source.currentContentRevision,
      addressEpoch: query.addressEpoch,
      opticsIdentity,
      opticsRevision,
      opticsEpoch: this.opticsEpoch,
      ommSerial: this.ordinalOmmSerial
    });

    const snapshot: WorldSceneQuerySnapshot = Object.freeze({
      owner: this,
      command,
      frameSerial: serial,
      demand,
      generation: rawGeneration,
      query,
      inlineQuery,
      transportVisibilityQuery,
      shadowOpticsBuffer: opticsBuf,
      hasTransparentCasters: query.hasTransparentShadowCasters,
      directionChangingTransparentCasters: input.runtime.nativeMaterials?.hasNoStraightTransparentTransmission===true,
      hasAlphaOmmCasters: query.hasAlphaOmmShadowCasters,
      coverageMaterials,
      fullMaterials,
      opticalVolumes,
      ready: epochsConsistent,
      support,
      windQualification:activeWind===null?null:Object.freeze({...activeWind,sourceAttributesReady:query.wpoAuxiliaryReady}),
      inlineReady: inlineQuery !== null,
      standaloneReady: demand.standalone && epochsConsistent && query.standaloneTraceReady,
      unreadyReason,
      qualificationFailure: !query.leasesValid ? "lease-invalid" : !ommAligned ? "ordinal-omm-unaligned" : transportVisibilityQuery === null ? "inline-cache-unavailable" : undefined,
      epochs,
      epochsConsistent
    });
    this.lastSnapshot = snapshot;
    return snapshot;
  }

  private buildUnreadySnapshot(
    command: GPUCommandContext,
    frameSerial: number,
    demand: WorldSceneQueryDemand,
    reason: WorldSceneQueryUnreadyReason,
    opticsIdentity = -1,
    opticsRevision = 0,
    qualificationFailure?: WorldSceneQuerySnapshot["qualificationFailure"],
    support:WorldSceneQuerySnapshot["support"]=null
  ): WorldSceneQuerySnapshot {
    return Object.freeze({
      owner: this,
      command,
      frameSerial,
      demand,
      generation: null,
      query: null,
      inlineQuery: null,
      transportVisibilityQuery: null,
      shadowOpticsBuffer: null,
      hasTransparentCasters: false,
      directionChangingTransparentCasters: false,
      hasAlphaOmmCasters: false,
      coverageMaterials: null,
      fullMaterials: null,
      opticalVolumes: null,
      ready: false,
      support,
      windQualification:null,
      inlineReady: false,
      standaloneReady: false,
      unreadyReason: reason,
      qualificationFailure,
      epochs: Object.freeze({
        leaseSerial: 0,
        geometryRevision: -1,
        addressEpoch: 0,
        opticsIdentity,
        opticsRevision,
        opticsEpoch: this.opticsEpoch,
        ommSerial: -1
      }),
      epochsConsistent: false
    });
  }

  async releaseWorld(fence: Promise<void>): Promise<void> {
    this.retire(fence);
    await fence.catch(() => undefined);
    await this.retirement;
  }

  retire(fence: Promise<void>): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    const lease = this.lease;
    const omm = this.ordinalOmmBuffer;
    const ommHandle = this.ordinalOmmHandle;
    const materials = this.materialPublication;
    const volumes=this.volumePublication;
    this.volumePublication=null;this.volumeRequest=null;
    const inlineAlphaBatch = this.inlineAlphaBatch;
    this.inlineAlphaDemand = false;
    this.inlineAlphaBatch = null;
    const releaseDemand = this.releaseQueryDemand;
    const extra = this.pendingRetire.splice(0, this.pendingRetire.length);
    this.lease = null;
    this.ordinalOmmBuffer = null;
    this.ordinalOmmHandle = null;
    this.ordinalOmmSource = null;
    this.ordinalOmmSerial = -1;
    this.materialPublication = null;
    this.requestedMaterials = null;
    this.releaseQueryDemand = null;
    this.lastSnapshot = null;
    const waitFence = Promise.allSettled([this.lastFence, fence]);
    this.retirement = waitFence
      .then(async () => {
        releaseDemand?.();
        await materials?.owner.retire();
        if(volumes!==null)this.destroyVolumes(volumes);
        await inlineAlphaBatch?.retire();
        materials?.lease.release();
        if (ommHandle !== null) {
          this.graphics.resource_accounting?.destroyed(ommHandle);
        }
        omm?.destroy();
        for (const fn of extra) {
          await fn();
        }
        if (lease !== null) {
          await lease.retire();
        }
      })
      .finally(() => {
        this.graphics.vram_governor?.notifyBudgetRecovery();
      })
      .then(
        () => undefined,
        () => undefined
      );
  }
}
