import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GeometryPageStreamingRuntimeV1 } from "../gpu/GeometryPageStreamingRuntime.js";
import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { ResourceHandle } from "../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../gpu/VirtualGeometryResidency.js";
import { packInstanceSwOmmTable, type SparseOpacityMicromapN3 } from "../geometry/SparseOpacityMicromap.js";
import { PipelineCompilationQueue } from "../gpu/PipelineCompilationQueue.js";
import {
  GI_LEASE_MAX_BYTES_PERFORMANCE,
  GI_LEASE_MAX_BYTES_QUALITY,
  GiSceneLease,
  type GiSceneGeneration
} from "./gi/GiSceneLease.js";
import { GiSceneMaterials } from "./gi/GiSceneMaterials.js";
import type { GiSceneQuery } from "./gi/GiSceneQuery.js";

const WORLD_MATERIAL_ENTRIES = 98304;
const WORLD_MATERIAL_BYTES = 10 * 1024 * 1024;
/** Unified fine clipmap half-extent (`42 * 1.5 = +-63 m` fine + far tier covering entire scene). */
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
  /** GI consumes standalone/inline queries and full hit materials. */
  readonly gi: boolean;
  /** Direct shadows (SunShadow / MegaLights / SharedShadowVolume) consume inline shadow queries. */
  readonly shadows: boolean;
  /** Solid refractive glass & caustics consume Core8 inline queries + coverage materials. */
  readonly glass: boolean;
  /** Volumetric froxel fog consumes Core8 inline queries + coverage materials when GI coupling is inactive. */
  readonly fog: boolean;
  /** Hybrid reflections consume inline CWBVH-8 queries + full hit materials even when GI is off or warming up. */
  readonly reflections: boolean;
  /** Budget profile for the shared acceleration lease. */
  readonly profile: "quality" | "performance";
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
  /** Same-generation shadow optics buffer bound into `inlineQuery`. */
  readonly shadowOpticsBuffer: GPUBuffer | null;
  readonly hasTransparentCasters: boolean;
  readonly hasAlphaOmmCasters: boolean;
  /** Same-generation Native coverage materials for Core8 alpha continuation (`null` when absent or out-of-epoch). */
  readonly coverageMaterials: ActiveCoverageMaterials | null;
  /** Same-generation full Native hit materials for GI / Reflections (`null` when not built or out-of-epoch). */
  readonly fullMaterials: ActiveWorldMaterials | null;
  readonly ready: boolean;
  readonly inlineReady: boolean;
  readonly unreadyReason: WorldSceneQueryUnreadyReason;
  readonly epochs: WorldSceneQueryEpochs;
  readonly epochsConsistent: boolean;
}

export function hasActiveWorldSceneQueryConsumer(demand: WorldSceneQueryDemand): boolean {
  return demand.gi || demand.shadows || demand.glass || demand.fog || demand.reflections;
}

/**
 * Single authoritative scene-query & acceleration-structure owner per scene world (R2.01).
 *
 * Completely decoupled from `GiRenderer`: owns the sole `GiSceneLease`, `GiSceneQuery` TLAS/BLAS,
 * ordinal `SW-OMM` table, shadow optics synchronization, and same-generation `GiSceneMaterials`
 * shared across GI, SunShadow, MegaLights, SharedShadowVolume, Froxel Fog, Solid Glass,
 * Refractive Caustics, and Hybrid Reflections.
 *
 * - Zero allocation (`0 B`) when no consumer is active (owner is never created / retired on fence).
 * - Toggling GI ON <-> OFF preserves the live acceleration structure with zero duplicate BVH build.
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

  private materialsOwner: GiSceneMaterials | null = null;
  private materialsMode: "none" | "coverage" | "full" = "none";
  private materialLease: { release(): void } | null = null;
  private materialsRevision = -1;
  private materialsContentRevision = -1;
  private materialsIdentity = -1;
  private latestMaterialsRevision = 0;
  private latestMaterialsIdentity = -1;
  private materialsPending: Promise<void> | null = null;
  private materialsPendingMode: "none" | "coverage" | "full" = "none";
  private queryDemandPending: Promise<void> | null = null;
  private releaseQueryDemand: (() => void) | null = null;

  private lastSceneRevision = -1;
  private encodedSerial = -1;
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

  get predictedInlineCache(): boolean | null {
    return this.stopped ? null : (this.lease?.predictedInlineCache ?? null);
  }

  /** Latest frozen same-frame snapshot published by `encodeFrame` (or `null` before first frame). */
  get currentSnapshot(): WorldSceneQuerySnapshot | null {
    return this.stopped ? null : this.lastSnapshot;
  }

  /** Active inline CWBVH-8 query when live, leases valid, and Core8-compatible. */
  get activeInlineQuery(): GiSceneQuery | null {
    if (this.stopped) {
      return null;
    }
    const query = this.lease?.generation?.query ?? null;
    if (query === null || !query.leasesValid || !query.shadowInlineReady || !query.canEncodeCoreMeta()) {
      return null;
    }
    return query;
  }

  get materials(): GiSceneMaterials | null {
    return this.stopped ? null : this.materialsOwner;
  }

  get materialsRevisionCurrent(): number {
    return this.materialsRevision;
  }

  get materialsContentRevisionCurrent(): number {
    return this.materialsContentRevision;
  }

  get materialsIdentityCurrent(): number {
    return this.materialsIdentity;
  }

  get byteLength(): number {
    if (this.stopped) {
      return 0;
    }
    return (
      (this.lease?.generation?.query.byteLength ?? 0) +
      (this.materialsOwner?.byteLength ?? 0) +
      (this.ordinalOmmBuffer?.size ?? 0)
    );
  }

  resolveActiveCoverageMaterials(command: GPUCommandContext): ActiveCoverageMaterials | null {
    if (this.stopped) {
      return null;
    }
    const materials = this.materialsOwner;
    if (
      materials === null ||
      !materials.hasCoverage ||
      !materials.lease.valid ||
      !materials.lease.isCurrent(command) ||
      this.materialsIdentity !== this.latestMaterialsIdentity ||
      this.materialsRevision !== this.latestMaterialsRevision
    ) {
      return null;
    }
    const virtualTextures = this.graphics.texture_residency.virtualTextures;
    if (materials.coverageVirtual && (this.releaseQueryDemand === null || virtualTextures === null)) {
      return null;
    }
    return {
      materials,
      revision: this.materialsRevision,
      identity: this.materialsIdentity,
      acquireVtQueryFeedback: (frameCommand: GPUCommandContext): GPUBuffer | undefined => {
        if (!materials.coverageVirtual || virtualTextures === null) {
          return undefined;
        }
        try {
          return virtualTextures.beginQueryFeedback(frameCommand);
        } catch {
          return undefined;
        }
      }
    };
  }

  resolveActiveFullMaterials(command: GPUCommandContext): ActiveWorldMaterials | null {
    if (this.stopped) {
      return null;
    }
    const materials = this.materialsOwner;
    if (
      materials === null ||
      this.materialsMode !== "full" ||
      !materials.lease.valid ||
      !materials.lease.isCurrent(command) ||
      this.materialsIdentity !== this.latestMaterialsIdentity ||
      this.materialsRevision !== this.latestMaterialsRevision
    ) {
      return null;
    }
    const virtualTextures = this.graphics.texture_residency.virtualTextures;
    if (materials.virtual && (this.releaseQueryDemand === null || virtualTextures === null)) {
      return null;
    }
    return {
      materials,
      revision: this.materialsRevision,
      contentRevision: this.materialsContentRevision,
      identity: this.materialsIdentity,
      acquireVtQueryFeedback: (frameCommand: GPUCommandContext): GPUBuffer | undefined => {
        if (!materials.virtual || virtualTextures === null) {
          return undefined;
        }
        try {
          return virtualTextures.beginQueryFeedback(frameCommand);
        } catch {
          return undefined;
        }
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
    void fence.catch(() => undefined).then(async () => {
      for (const fn of batch) {
        await fn();
      }
    });
  }

  private syncMaterials(
    command: GPUCommandContext,
    runtime: GpuRenderWorldRuntime,
    needFullMaterials: boolean,
    pipelineDependencies?: readonly number[]
  ): void {
    const native = runtime.nativeMaterials;
    const hasMask = native?.hasMask === true;
    const revision = native?.revision ?? 0;
    const contentRevision = native?.giContentRevision ?? revision;
    const identity = native?.identity ?? -1;
    this.latestMaterialsIdentity = identity;
    this.latestMaterialsRevision = revision;

    const desiredMode: "none" | "coverage" | "full" =
      native === null || native === undefined || revision === 0
        ? "none"
        : needFullMaterials
          ? "full"
          : hasMask
            ? "coverage"
            : "none";

    if (desiredMode === "none") {
      if (this.materialsOwner !== null || this.materialLease !== null || this.releaseQueryDemand !== null) {
        const staleOwner = this.materialsOwner;
        const staleLease = this.materialLease;
        const staleDemand = this.releaseQueryDemand;
        this.materialsOwner = null;
        this.materialsMode = "none";
        this.materialLease = null;
        this.releaseQueryDemand = null;
        this.materialsRevision = -1;
        this.materialsContentRevision = -1;
        this.materialsIdentity = -1;
        this.scheduleRetire(async () => {
          staleDemand?.();
          await staleOwner?.retire();
          staleLease?.release();
        });
      }
      return;
    }

    if (this.materialsOwner !== null && identity !== this.materialsIdentity) {
      const staleOwner = this.materialsOwner;
      const staleLease = this.materialLease;
      this.materialsOwner = null;
      this.materialsMode = "none";
      this.materialLease = null;
      this.materialsRevision = -1;
      this.materialsContentRevision = -1;
      this.materialsIdentity = -1;
      this.scheduleRetire(async () => {
        await staleOwner.retire();
        staleLease?.release();
      });
    }

    // Keep an already-built same-generation `"full"` table when stepping down to `"coverage"`
    // so GI ON -> OFF never opens a multi-frame coverage dropout gap; upgrade immediately when
    // `"full"` is requested while only `"coverage"` is resident.
    const modeSatisfied =
      this.materialsMode === desiredMode ||
      (desiredMode === "coverage" && this.materialsMode === "full" && this.materialsOwner?.hasCoverage === true);
    const stale =
      revision !== this.materialsRevision || identity !== this.materialsIdentity || !modeSatisfied;

    if (stale && (this.materialsPending === null || (desiredMode === "full" && this.materialsPendingMode !== "full"))) {
      const buildFull = desiredMode === "full";
      const coverageOnly = !buildFull;
      const lease = native!.retainGiResources(command);
      let builtSources: ReturnType<NonNullable<typeof native>["buildGiMaterialSources"]>;
      try {
        builtSources = native!.buildGiMaterialSources(lease, coverageOnly);
      } catch (error) {
        lease.release();
        throw error;
      }
      const queue = PipelineCompilationQueue.forDevice(this.graphics.device);
      this.materialsPendingMode = desiredMode;
      const task = queue
        .withScope(
          {
            caller: "WorldSceneQuery.syncMaterials",
            phase: "gi-world",
            dependencies: pipelineDependencies
          },
          () =>
            GiSceneMaterials.create(
              this.graphics.device,
              lease,
              builtSources,
              WORLD_MATERIAL_ENTRIES,
              WORLD_MATERIAL_BYTES,
              this.graphics.resource_accounting,
              coverageOnly
            )
        )
        .then(
          (materials) => {
            if (
              this.stopped ||
              identity !== this.latestMaterialsIdentity ||
              revision < this.latestMaterialsRevision ||
              (coverageOnly && !materials.hasCoverage)
            ) {
              void materials.retire();
              lease.release();
              return;
            }
            if (
              !buildFull &&
              this.materialsMode === "full" &&
              this.materialsIdentity === identity &&
              this.materialsRevision === revision
            ) {
              void materials.retire();
              lease.release();
              return;
            }
            const previous = this.materialsOwner;
            const previousLease = this.materialLease;
            this.materialsOwner = materials;
            this.materialsMode = buildFull ? "full" : "coverage";
            this.materialLease = lease;
            this.materialsRevision = revision;
            this.materialsContentRevision = contentRevision;
            this.materialsIdentity = identity;
            if (previous !== null || previousLease !== null) {
              this.scheduleRetire(async () => {
                await previous?.retire();
                previousLease?.release();
              });
            }
          },
          (error) => {
            lease.release();
            if (this.materialsOwner !== null && revision !== this.materialsRevision) {
              const superseded = this.materialsOwner;
              const supersededLease = this.materialLease;
              this.materialsOwner = null;
              this.materialsMode = "none";
              this.materialLease = null;
              this.materialsRevision = -1;
              this.materialsContentRevision = -1;
              this.materialsIdentity = -1;
              this.scheduleRetire(async () => {
                await superseded.retire();
                supersededLease?.release();
              });
            }
            if (buildFull) {
              this.failure = error;
            }
          }
        )
        .finally(() => {
          if (this.materialsPending === task) {
            this.materialsPending = null;
            this.materialsPendingMode = "none";
          }
        });
      this.materialsPending = task;
    }

    const materials = this.materialsOwner;
    const needsVtDemand =
      materials !== null &&
      ((this.materialsMode === "full" && materials.virtual) || materials.coverageVirtual);
    if (needsVtDemand && this.releaseQueryDemand === null && this.queryDemandPending === null) {
      const virtualTextures = this.graphics.texture_residency.virtualTextures;
      if (virtualTextures !== null) {
        this.queryDemandPending = virtualTextures
          .enableQueryFeedback()
          .then(
            () => {
              if (!this.stopped && this.materialsOwner !== null) {
                this.releaseQueryDemand = virtualTextures.retainQueryDemand();
              }
            },
            (error) => {
              if (!this.stopped && needFullMaterials) {
                this.failure = error;
              }
            }
          )
          .finally(() => {
            this.queryDemandPending = null;
          });
      } else if (this.materialsMode === "full" && materials!.virtual) {
        throw new Error("WorldSceneQuery VT materials require the VT residency owner");
      }
    }
  }

  /**
   * Synchronizes per-instance N=3 SW-OMM & transparent shadow optics onto the active `GiSceneQuery`.
   * Remaps `GpuScene` physical instance slots (`swOmmBySlot`) into compacted `GiSceneLease` ordinal
   * space (`0..source.count - 1`) and validates `(productTableSlot, productGeneration, geometryIndex)`
   * against `generation.source.geometryKeys` so cross-generation OMMs are strictly rejected.
   */
  syncShadowResources(options: {
    readonly swOmmBySlot?: ReadonlyMap<number, SparseOpacityMicromapN3> | null;
    readonly fallbackOmmWords?: GPUBuffer | null;
    readonly optics?: GPUBuffer | null;
    readonly hasTransparentCasters?: boolean;
    readonly opticsIdentity?: number;
    readonly opticsRevision?: number;
  }): void {
    const generation = this.lease?.generation ?? null;
    const query = generation?.query ?? null;
    if (query === null || !query.shadowInlineReady) {
      return;
    }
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
          if (binding !== undefined && ord * 3 + 2 < geomKeys.length) {
            const keySlot = geomKeys[ord * 3]!;
            const keyGen = geomKeys[ord * 3 + 1]!;
            const keyGeom = geomKeys[ord * 3 + 2]!;
            if (
              (binding.productTableSlot !== undefined && binding.productTableSlot !== keySlot) ||
              (binding.productGeneration !== undefined && binding.productGeneration !== keyGen) ||
              (binding.geometryIndex !== undefined && binding.geometryIndex !== keyGeom)
            ) {
              continue;
            }
          }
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
    } else if (this.ordinalOmmBuffer !== null) {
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

    const activeOmmBuffer = this.ordinalOmmBuffer ?? options.fallbackOmmWords ?? null;
    let hasAlphaTestedCasters = false;
    let hasUnbackedAlphaTestedCasters = false;
    const instFlags = generation?.source.instanceFlags;
    const physSlots = generation?.source.physicalSlots;
    const alphaReq = GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.AlphaTested;
    if (instFlags !== undefined && physSlots !== undefined) {
      for (let ord = 0; ord < instFlags.length; ord++) {
        const f = instFlags[ord]!;
        if ((f & alphaReq) === alphaReq && (f & GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow) === 0) {
          hasAlphaTestedCasters = true;
          if (activeOmmBuffer === null) {
            hasUnbackedAlphaTestedCasters = true;
            break;
          }
          if (this.ordinalOmmBuffer !== null && !(this.ordinalOmmCoveredOrdinals?.has(ord) ?? false)) {
            hasUnbackedAlphaTestedCasters = true;
            break;
          }
        }
      }
    }

    query.setShadowResources({
      ommWords: activeOmmBuffer,
      optics: nextOptics,
      hasTransparentCasters: options.hasTransparentCasters === true,
      hasAlphaTestedCasters,
      hasUnbackedAlphaTestedCasters,
      opticsEpoch: this.opticsEpoch,
      ommEpoch: this.ordinalOmmEpoch
    });
  }

  /**
   * Advances the single scene acceleration lease & materials ONCE per scene frame BEFORE any
   * consumer pass (`SharedShadowVolume`, `GI`, `Fog`, `Reflections`, `SunShadow`, `DeferredResolve`,
   * `Caustics`, `SolidGlassRefraction`) encodes, returning one frozen same-frame snapshot.
   */
  encodeFrame(
    command: GPUCommandContext,
    input: {
      readonly runtime: GpuRenderWorldRuntime;
      readonly products: readonly VirtualGeometryResidency[];
      readonly cameraPosition: readonly [number, number, number];
      readonly trailingTransactions: boolean;
      readonly demand: WorldSceneQueryDemand;
      readonly pipelineDependencies?: readonly number[];
    }
  ): WorldSceneQuerySnapshot {
    if (this.failure !== undefined) {
      const error = this.failure;
      this.failure = undefined;
      throw error;
    }
    const demand = Object.freeze({ ...input.demand });
    if (this.stopped) {
      return this.buildUnreadySnapshot(command, 0, demand, "retired");
    }
    const device = this.graphics.device;
    const maxStorage = device.limits?.maxStorageBuffersPerShaderStage ?? 0;
    if (maxStorage < 8 || input.products.length === 0) {
      return this.buildUnreadySnapshot(command, this.frameSerial, demand, "uninitialized");
    }

    const needStandaloneTrace = demand.gi && maxStorage >= 12;
    if (this.lease === null) {
      this.lease = new GiSceneLease(device, this.graphics.gpu_scene, this.graphics.resource_accounting, this.streaming, {
        accountingOwner: "WorldSceneQuery",
        needStandaloneTrace,
        requireInlineCache: true
      });
    } else {
      this.lease.setNeedStandaloneTrace(needStandaloneTrace);
    }

    // Multiple views of the same scene on the same command reuse the exact same frozen snapshot.
    if (this.lastSnapshot !== null && this.lastSnapshot.command === command) {
      return this.lastSnapshot;
    }

    const serial = ++this.frameSerial;
    const prevEncoded = this.encodedSerial;
    const prevSceneRev = this.lastSceneRevision;
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
        this.drainRetire(fence);
      },
      aborted: () => {
        if (!this.stopped) {
          this.encodedSerial = prevEncoded;
          this.lastSceneRevision = prevSceneRev;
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

    this.encodedSerial = serial;

    const gpuScene = this.graphics.gpu_scene;
    const readable = gpuScene.queryBindingsReadable(command);
    const sceneRevNow = readable ? gpuScene.effectiveContentRevision(command) : this.lastSceneRevision;
    let allowInPlaceRefresh = false;
    if (this.lastSceneRevision >= 0 && readable && sceneRevNow !== this.lastSceneRevision) {
      const changes = gpuScene.changesSince(this.lastSceneRevision, command);
      if (changes.kind === "ok" && changes.entries.length > 0) {
        let structural = false;
        for (let i = 0; i < changes.entries.length; i++) {
          const kind = changes.entries[i]!.kind;
          if (kind !== "transform" && kind !== "material") {
            structural = true;
            break;
          }
        }
        allowInPlaceRefresh = !structural;
      }
      this.lastSceneRevision = Math.max(sceneRevNow, changes.toRevision);
    } else if (this.lastSceneRevision < 0 && readable) {
      this.lastSceneRevision = sceneRevNow;
    }

    this.lease.frame(command, serial, {
      world: input.runtime.instanceHandle,
      products: input.products,
      window: { center: input.cameraPosition, half: WORLD_SCENE_QUERY_HALF_EXTENT },
      trailingTransactions: input.trailingTransactions,
      allowInPlaceRefresh,
      maxQueryBytes:
        demand.profile === "quality"
          ? GI_LEASE_MAX_BYTES_QUALITY
          : GI_LEASE_MAX_BYTES_PERFORMANCE
    });

    const needFullMaterials = demand.gi || demand.reflections;
    this.syncMaterials(command, input.runtime, needFullMaterials, input.pipelineDependencies);

    const rawGeneration = this.lease.generation;
    const native = input.runtime.nativeMaterials;
    const pub = native?.publication;
    const opticsIdentity = native?.identity ?? -1;
    const opticsRevision = native?.revision ?? 0;

    if (rawGeneration === null) {
      const snap = this.buildUnreadySnapshot(command, serial, demand, "building", opticsIdentity, opticsRevision);
      this.lastSnapshot = snap;
      return snap;
    }

    // Never bind a generation whose retained product page leases were invalidated (e.g. during page/product swap).
    if (!rawGeneration.query.leasesValid) {
      const snap = this.buildUnreadySnapshot(command, serial, demand, "stale-epoch", opticsIdentity, opticsRevision);
      this.lastSnapshot = snap;
      return snap;
    }

    this.lease.observe(command);
    rawGeneration.transforms.encode(command);
    if (allowInPlaceRefresh) {
      rawGeneration.query.invalidateTopLevel();
    }
    rawGeneration.query.ensureTopLevelBuilt(command);

    if (pub !== undefined) {
      this.syncShadowResources({
        swOmmBySlot: input.runtime.swOmmBySlot,
        fallbackOmmWords: pub.ommWordsBuffer,
        optics: pub.shadowOpticsBuffer,
        hasTransparentCasters: pub.hasTransparentShadowOptics,
        opticsIdentity,
        opticsRevision
      });
    } else {
      this.syncShadowResources({
        swOmmBySlot: null,
        fallbackOmmWords: null,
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
    const coreMetaCompatible = query.shadowInlineReady && query.canEncodeCoreMeta(opticsBuf);
    const epochsConsistent = query.leasesValid && ommAligned;
    const inlineQuery = coreMetaCompatible && epochsConsistent ? query : null;
    const unreadyReason: WorldSceneQueryUnreadyReason = !epochsConsistent
      ? "stale-epoch"
      : inlineQuery === null
        ? "no-inline-cache"
        : "none";

    const coverageMaterials = this.resolveActiveCoverageMaterials(command);
    const fullMaterials = this.resolveActiveFullMaterials(command);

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
      shadowOpticsBuffer: opticsBuf,
      hasTransparentCasters: query.hasTransparentShadowCasters,
      hasAlphaOmmCasters: query.hasAlphaOmmShadowCasters,
      coverageMaterials,
      fullMaterials,
      ready: epochsConsistent,
      inlineReady: inlineQuery !== null,
      unreadyReason,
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
    opticsRevision = 0
  ): WorldSceneQuerySnapshot {
    return Object.freeze({
      owner: this,
      command,
      frameSerial,
      demand,
      generation: null,
      query: null,
      inlineQuery: null,
      shadowOpticsBuffer: null,
      hasTransparentCasters: false,
      hasAlphaOmmCasters: false,
      coverageMaterials: null,
      fullMaterials: null,
      ready: false,
      inlineReady: false,
      unreadyReason: reason,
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
    const materials = this.materialsOwner;
    const materialLease = this.materialLease;
    const releaseDemand = this.releaseQueryDemand;
    const extra = this.pendingRetire.splice(0, this.pendingRetire.length);
    this.lease = null;
    this.ordinalOmmBuffer = null;
    this.ordinalOmmHandle = null;
    this.ordinalOmmSource = null;
    this.ordinalOmmSerial = -1;
    this.materialsOwner = null;
    this.materialsMode = "none";
    this.materialLease = null;
    this.releaseQueryDemand = null;
    this.materialsRevision = -1;
    this.materialsContentRevision = -1;
    this.materialsIdentity = -1;
    this.lastSnapshot = null;
    const waitFence = Promise.allSettled([this.lastFence, fence]);
    this.retirement = waitFence
      .then(async () => {
        releaseDemand?.();
        await materials?.retire();
        materialLease?.release();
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
      .then(
        () => undefined,
        () => undefined
      );
  }
}
