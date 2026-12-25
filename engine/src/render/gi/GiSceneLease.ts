import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import { geometryQueryIndex } from "../../assets/geometry-product/GeometryQueryProduct.js";
import { geometryQueryCut, type GeometryQueryCut } from "../../gpu/GeometryQueryCut.js";
import { GeometryQueryInstanceSnapshot } from "../../gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryTransforms } from "../../gpu/GeometryQueryTransforms.js";
import { GeometryQueryWorkingSet } from "../../gpu/GeometryQueryWorkingSet.js";
import type { GpuScene, InstanceSetHandle } from "../../gpu/GpuScene.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GeometryQueryGeometryLease, VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES
} from "../../gpu/GeometryQueryDirectory.js";
import { GiSceneQuery, type GiSceneQueryDomain } from "./GiSceneQuery.js";
import { GI_SCENE_ASSET_BYTES, GI_SCENE_NODE_BYTES } from "./GiSceneIndex.js";

/** Domain box: half extent around the camera and the inner box that keeps it. */
export interface GiLeaseWindow {
  readonly center: readonly [number, number, number];
  readonly half: number;
}

/** One complete, current scene query generation (approved B1 production, option 2). */
export interface GiSceneGeneration {
  readonly serial: number;
  readonly tier: "coarse" | "fine";
  readonly domain: GiSceneQueryDomain;
  readonly source: GeometryQueryInstanceSnapshot;
  readonly transforms: GeometryQueryTransforms;
  readonly query: GiSceneQuery;
  readonly leases: readonly GeometryQueryGeometryLease[];
  readonly products?: readonly VirtualGeometryResidency[];
}

interface Pending {
  readonly tier: "coarse" | "fine";
  readonly reason: "refresh" | "upgrade";
  readonly window: GiLeaseWindow;
  readonly queryBytes: number;
  readonly fineErrorIndex: number;
  readonly source: GeometryQueryInstanceSnapshot;
  readonly products: readonly VirtualGeometryResidency[];
  sets: readonly { product: VirtualGeometryResidency; set: GeometryQueryWorkingSet }[];
  readonly cuts: (GeometryQueryCut | undefined)[];
  readonly selectedErrors: number[];
  readonly requested: boolean[];
  building: boolean;
  abandoned: boolean;
}

export const GI_LEASE_MAX_BYTES_PERFORMANCE = 64 * 1024 * 1024;
export const GI_LEASE_MAX_BYTES_QUALITY = 128 * 1024 * 1024;
/** Object-space coverage error admitted for assets outside the clipmap domain (far tier). */
const FAR_ERROR = 0.25;
/** Root-level cold-start error so Gen 1 builds immediately from already-resident coarse geometry. */
const COLD_ROOT_ERROR = 1e6;
/** Progressive object-space coverage-error ladder for fine-tier GI cuts when a scene's
 * full exact-leaf cut exceeds the admitted query metadata budget (0 = exact leaves,
 * unchanged for normal scenes; coarser steps remain finer than the 0.10 m World SDF voxel). */
const FINE_ERROR_LADDER: readonly number[] = Object.freeze([0, 0.01, 0.03, 0.08, FAR_ERROR]);

function estimateTopReserveBytes(instanceCount: number): number {
  const leafCount = 2 ** Math.ceil(Math.log2(Math.max(1, instanceCount)));
  return leafCount * 64 + 2 * 1024 * 1024;
}

function estimateCutIndexBytes(cut: GeometryQueryCut): number {
  const directoryBytes =
    GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES +
    cut.clusters.length * (GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES + 4) +
    4 +
    cut.primitiveCount * 4;
  return (
    directoryBytes +
    cut.assets.length * GI_SCENE_ASSET_BYTES +
    cut.clusters.length * 2 * GI_SCENE_NODE_BYTES
  );
}

/** Exact per-primitive decoded CWBVH-8 triangle cache footprint (`36 B tri + 4 B orig + 12 B normal + 16 B Core8 meta copy = 68 B`). */
const GI_INLINE_CACHE_BYTES_PER_PRIMITIVE = 52;
/** Additional Core8 merged-meta arena copy bytes per primitive (`4 B triOrig + 12 B triNormals`) so Core8 never fails after cache admission. */
const GI_CORE8_META_BYTES_PER_PRIMITIVE = 16;

function estimateCutBudgetBytes(cut: GeometryQueryCut, includeInlineCache: boolean): number {
  const indexBytes = estimateCutIndexBytes(cut);
  if (!includeInlineCache) {
    return indexBytes;
  }
  return (
    indexBytes +
    cut.primitiveCount * (GI_INLINE_CACHE_BYTES_PER_PRIMITIVE + GI_CORE8_META_BYTES_PER_PRIMITIVE) +
    cut.clusters.length * 160
  );
}

export interface GiSceneLeaseOptions {
  readonly accountingOwner?: string;
  /** True when standalone `GiSceneQuery.encode()` trace pipelines are required (e.g. GI / GiExactTrace). */
  readonly needStandaloneTrace?: boolean;
  /** True to reserve inline CWBVH-8 triangle cache + Core8 arena bytes during cut selection so published generations stay inline-capable. */
  readonly requireInlineCache?: boolean;
}

/**
 * Checks whether the scene's full leaf geometry across `products` fits inside `GiSceneQuery`'s decoded
 * inline CWBVH-8 triangle cache (`shadowInlineReady === true`).
 * - Returns `true` when the entire scene's leaf geometry fits within `maxQueryBytes` & binding limits
 *   (so CWBVH-8 inline world-trace can compile immediately at scene prewarm with zero wasted SDF compile).
 * - Returns `null` when total leaf geometry exceeds the budget (mega-scene where only the active fine
 *   clipmap cut decides `shadowInlineReady`, avoiding premature compilation of unreachable CWBVH-8 shaders).
 */
export function estimateProductsFitGiInlineCache(
  device: GPUDevice,
  products: readonly VirtualGeometryResidency[],
  maxQueryBytes = GI_LEASE_MAX_BYTES_PERFORMANCE
): boolean | null {
  if (products.length === 0) {
    return null;
  }
  const maxBinding = device.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024;
  const maxWorkgroups = device.limits?.maxComputeWorkgroupsPerDimension ?? 65535;
  const queryBytes = Math.max(16 * 1024 * 1024, Math.min(maxQueryBytes, Math.floor(maxBinding * 0.75)));
  let totalLeafClusters = 0;
  let totalLeafPrimitives = 0;
  for (const product of products) {
    const qIdx = geometryQueryIndex(product.descriptor);
    const clustersBase = qIdx.clusters;
    for (let c = 0; c < qIdx.clusterCount; c++) {
      const fine = qIdx.view.getUint32(clustersBase + c * 8, true);
      if (fine === 0xffffffff) {
        totalLeafClusters++;
        totalLeafPrimitives += qIdx.view.getUint32(clustersBase + c * 8 + 4, true) & 65535;
      }
    }
  }
  if (totalLeafClusters === 0 || totalLeafPrimitives === 0) {
    return true;
  }
  const cacheBytes = totalLeafPrimitives * 36;
  const totalCacheAndMeta = totalLeafPrimitives * GI_INLINE_CACHE_BYTES_PER_PRIMITIVE + totalLeafClusters * 160;
  if (
    totalLeafClusters <= maxWorkgroups &&
    cacheBytes <= maxBinding &&
    totalCacheAndMeta <= queryBytes * 0.85
  ) {
    return true;
  }
  return null;
}

/**
 * Clipmap-domain geometry leases for the B1 World field. Per Product a GPU working set
 * reduces the instances overlapping the lease domain to a per-asset demand; the delayed
 * cut is requested from the shared streaming owner. Once every page of every cut is
 * resident, the leases are retained and a new GiSceneQuery is built off the frame; the
 * owner publishes it as the next generation. Rays leaving the domain are Unknown.
 * The previous generation is released after the fence of its last consumer frame.
 */
export class GiSceneLease {
  private current: GiSceneGeneration | null = null;
  private pending: Pending | null = null;
  private serial = 0;
  private stopped = false;
  private failure: unknown;
  private fineErrorIndex = 0;
  private coarseSufficient = false;
  // A stale published generation may span many replacement attempts. Its bounded
  // budget retry ladder belongs to the recovery target, not to each frame.
  private recoveringGeneration: GiSceneGeneration | null = null;
  private recoveryProducts: readonly { product: VirtualGeometryResidency; generation: number; slot: number }[] = [];
  private lastQueryBytes = 0;
  private readonly retiring = new Set<Promise<void>>();
  private readonly accountingOwner: string;
  private needStandaloneTrace: boolean;
  private readonly requireInlineCache: boolean;

  constructor(
    private readonly device: GPUDevice,
    private readonly scene: GpuScene,
    private readonly accounting: ResourceAccounting | undefined,
    private readonly streaming: () => GeometryPageStreamingRuntimeV1 | undefined,
    options?: GiSceneLeaseOptions
  ) {
    this.accountingOwner = options?.accountingOwner ?? "WorldSceneQuery";
    this.needStandaloneTrace = options?.needStandaloneTrace ?? true;
    this.requireInlineCache = options?.requireInlineCache ?? true;
    const minStorageBuffers = this.needStandaloneTrace ? 12 : 8;
    const maxStorage = device.limits?.maxStorageBuffersPerShaderStage ?? minStorageBuffers;
    if (maxStorage < minStorageBuffers) {
      throw new Error(
        `WorldSceneQuery/scene lease requires maxStorageBuffersPerShaderStage >= ${minStorageBuffers} (got ${maxStorage})`
      );
    }
  }

  /** Updates standalone-trace demand without rebuilding the live generation or BVH. */
  setNeedStandaloneTrace(need: boolean): void {
    this.needStandaloneTrace = need;
    if (need && this.current !== null && !this.current.query.standaloneTraceReady) {
      void this.current.query.ensureStandaloneTrace().catch(() => undefined);
    }
  }

  get generation(): GiSceneGeneration | null {
    return this.current;
  }

  /**
   * Authoritative prediction of whether the steady fine GI query generation has `shadowInlineReady`
   * (`36 B/tri` decoded triangle cache resident). Derived strictly from the exact `GiSceneQuery`
   * capacity check on the live fine generation or pending fine cut (never a heuristic).
   */
  get predictedInlineCache(): boolean | null {
    if (this.current !== null && (this.current.tier === "fine" || this.coarseSufficient)) {
      return this.current.query.shadowInlineReady;
    }
    const pending = this.pending;
    if (pending !== null && pending.tier === "fine" && pending.cuts.length > 0 && pending.cuts.every((c) => c !== undefined)) {
      const maxBinding = this.device.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024;
      const maxWorkgroups = this.device.limits?.maxComputeWorkgroupsPerDimension ?? 65535;
      let totalClusters = 0;
      let totalPrimitives = 0;
      let totalIndexBytes = 0;
      for (const cut of pending.cuts) {
        totalClusters += cut!.clusters.length;
        totalPrimitives += cut!.primitiveCount;
        totalIndexBytes += estimateCutIndexBytes(cut!);
      }
      const topReserve = estimateTopReserveBytes(pending.source.count);
      const cacheBytes = totalPrimitives * 36;
      const totalNeeded =
        totalIndexBytes +
        topReserve +
        totalPrimitives * (GI_INLINE_CACHE_BYTES_PER_PRIMITIVE + GI_CORE8_META_BYTES_PER_PRIMITIVE) +
        totalClusters * 160;
      return totalClusters > 0 && totalClusters <= maxWorkgroups && cacheBytes <= maxBinding && totalNeeded <= pending.queryBytes;
    }
    return null;
  }

  get error(): unknown {
    return this.failure;
  }

  /** Whether `window` stays inside the current domain's inner half (hysteresis). */
  private contains(window: GiLeaseWindow): boolean {
    const domain = this.current?.domain ?? this.pending?.window;
    if (domain === undefined) return false;
    const box = "low" in domain ? domain : null;
    if (box === null) return false;
    for (let axis = 0; axis < 3; axis++) {
      const center = (box.low[axis]! + box.high[axis]!) / 2;
      const half = (box.high[axis]! - box.low[axis]!) / 2;
      if (Math.abs(window.center[axis]! - center) > half - window.half) return false;
    }
    return true;
  }

  /**
   * Per frame on the primary View's command: start a new generation when the camera
   * leaves the inner box or the instance world changed, encode the working-set demand,
   * consume completed demand and, once resident, build the next query off the frame.
   */
  frame(command: GPUCommandContext, frameIndex: number, input: {
    readonly world: InstanceSetHandle;
    readonly products: readonly VirtualGeometryResidency[];
    readonly window: GiLeaseWindow;
    /** A prepared transaction joins this command's submission and may mutate GpuScene in its
     * pre-finish work, after this frame encoded: a capture here would be stale at finish. */
    readonly trailingTransactions: boolean;
    /** When true (G3a non-structural patch), attempt in-place snapshot/transform refresh instead of lease rebuild. */
    readonly allowInPlaceRefresh?: boolean;
    /** Material directory replacement can reuse AS only after ordinal/key/lifetime proof. */
    readonly allowMaterialRemap?: boolean;
    /** Admitted GPU byte budget for GiSceneQuery metadata + BVH + optional triangle cache. */
    readonly maxQueryBytes?: number;
  }): void {
    if (this.stopped) {
      return;
    }
    if (this.failure !== undefined) {
      const error = this.failure;
      this.failure = undefined;
      throw error;
    }
    const maxBindingBudget = Math.floor(this.device.limits.maxStorageBufferBindingSize * 0.75);
    const queryBytes = Math.max(
      16 * 1024 * 1024,
      Math.min(input.maxQueryBytes ?? GI_LEASE_MAX_BYTES_PERFORMANCE, maxBindingBudget)
    );
    if (queryBytes > this.lastQueryBytes) {
      this.fineErrorIndex = 0;
      this.coarseSufficient = false;
    }
    this.lastQueryBytes = queryBytes;
    // Another command's uncommitted GpuScene mutation: nothing can be captured this frame.
    if (!this.scene.queryBindingsReadable(command)) {
      return;
    }
    const productMismatch =
      this.current !== null && !this.matchesGenerationProducts(this.current, input.products);
    const invalidLeases = this.current !== null && !this.current.query.leasesValid;
    let stale = this.current !== null && (!this.current.source.isCurrent(command) || productMismatch || invalidLeases);
    const outside = this.current === null || !this.contains(input.window);
    if (
      stale &&
      !productMismatch && !invalidLeases &&
      this.current !== null &&
      this.refreshProvenSource(command, this.current.source, input)
    ) {
      // Refresh the live generation's transforms & TLAS in place even when `outside` is true:
      // `this.current` still serves shadow/GI rays until a centered replacement promotes, so
      // blocking in-place refresh while `outside` freezes moving casters at the stale snapshot.
      this.current.transforms.refresh(command);
      this.current.query.invalidateTopLevel();
      stale = false;
    }
    if (this.pending !== null) {
      const pendingProductsMismatch =
        this.pending.products.length !== input.products.length ||
        this.pending.products.some((p, idx) => p !== input.products[idx]);
      if (pendingProductsMismatch || input.products.length === 0) {
        this.abandon(this.pending);
        this.resetCutRecovery();
      }
    }
    if (stale && this.current !== null) {
      const newTarget =
        this.recoveringGeneration !== this.current ||
        this.recoveryProducts.length !== input.products.length ||
        this.recoveryProducts.some(({ product, generation, slot }, index) =>
          product !== input.products[index] ||
          generation !== product.productGeneration ||
          slot !== product.productTableSlot
        );
      if (newTarget) {
        this.resetCutRecovery();
        this.recoveringGeneration = this.current;
        this.recoveryProducts = input.products.map((product) => ({
          product, generation: product.productGeneration, slot: product.productTableSlot
        }));
      }
    } else {
      this.recoveringGeneration = null;
      this.recoveryProducts = [];
    }
    const needsFineUpgrade =
      this.current !== null &&
      this.current.tier === "coarse" &&
      !this.coarseSufficient;
    if ((stale || outside || needsFineUpgrade) && this.pending === null && input.products.length > 0) {
      // A trailing transaction may still mutate GpuScene before this command finishes; the
      // capture would then fail its own currentness guard. Drop this frame's demand and
      // capture on the next frame, after the transaction committed.
      if (!input.trailingTransactions) {
        // Cold-start progressive readiness: build Gen 1 immediately from already-resident
        // coarse pages so GI lights up right away, then seamlessly upgrade to the exact
        // fine clipmap cut in the background while Gen 1 stays live.
        const reason: "refresh" | "upgrade" = this.current === null || stale || outside ? "refresh" : "upgrade";
        const tier: "coarse" | "fine" =
          this.current === null || (reason === "refresh" && this.coarseSufficient) ? "coarse" : "fine";
        this.begin(command, input, tier, reason, queryBytes);
      }
      return;
    }
    const pending = this.pending;
    if (pending === null || pending.building || pending.abandoned) {
      return;
    }
    if (!pending.source.isCurrent(command)) {
      // Do not livelock-abandon an in-flight window-shift or coarse->fine build on continuous
      // non-structural rigid-body motion; refresh the pending snapshot in place instead.
      if (
        !(
          this.refreshProvenSource(command, pending.source, input)
        )
      ) {
        this.abandon(pending);
        // The actual candidate source changed structurally. Its next replacement
        // gets a fresh fine budget ladder; a budget-only retry never comes here.
        this.resetCutRecovery();
        return;
      }
    }
    const streaming = this.streaming();
    let missingCuts = false;
    for (let index = 0; index < pending.sets.length; index++) {
      const entry = pending.sets[index]!;
      const existingCut = pending.cuts[index];
      if (existingCut === undefined) {
        entry.set.encode(command, frameIndex);
        missingCuts = true;
      } else if (streaming !== undefined && entry.product.publicationActive) {
        if (!pending.requested[index]) {
          streaming.requestQueryCut(entry.product, existingCut, performance.now(), entry.set);
          pending.requested[index] = true;
        } else if (!entry.product.queryPagesAvailable(existingCut.pages)) {
          streaming.requestQueryCut(entry.product, existingCut, performance.now(), entry.set, true);
        }
      }
    }
    if (!missingCuts) {
      command.observeSubmission({
        submitted: () => {
          queueMicrotask(() => {
            if (pending.abandoned || this.pending !== pending || this.stopped) {
              return;
            }
            try {
              this.tryBuild(pending);
            } catch (error) {
              this.failure = error;
            }
          });
        },
        aborted: () => {},
        failed: () => {}
      });
      return;
    }
    if (frameIndex < 2) {
      return;
    }
    void Promise.all(
      pending.sets.map(async ({ set }, index) => {
        if (pending.cuts[index] !== undefined || pending.abandoned) {
          return;
        }
        const cut = await set.consumeCompleted(frameIndex - 2, streaming);
        if (pending.abandoned || this.pending !== pending || this.stopped) {
          return;
        }
        if (cut !== undefined) {
          pending.cuts[index] = cut;
          if (streaming !== undefined) {
            pending.requested[index] = true;
          }
        }
      })
    ).then(
      () => {
        if (pending.abandoned || this.pending !== pending || this.stopped) {
          return;
        }
        this.tryBuild(pending);
      },
      (error) => {
        if (pending.abandoned || this.stopped) {
          return;
        }
        if (this.pending === pending) {
          this.abandon(pending);
        }
        this.failure = error;
      }
    );
  }

  /** Journal hints permit a cheap refresh. They do not decide structural equivalence.
   * If the hint is unavailable/coarse, the existing strict ordinal/product-geometry/lifetime
   * proof can still qualify the current source after a table replacement. Never refresh
   * across a trailing mutation, a different Product set, or a failed geometry identity proof. */
  private refreshProvenSource(
    command: GPUCommandContext, source: GeometryQueryInstanceSnapshot,
    input: { readonly trailingTransactions: boolean; readonly allowInPlaceRefresh?: boolean; readonly allowMaterialRemap?: boolean }
  ): boolean {
    if (input.trailingTransactions) return false;
    if (input.allowMaterialRemap === true) return source.refreshInPlace(command, true);
    if (input.allowInPlaceRefresh === true && source.refreshInPlace(command)) return true;
    return source.refreshInPlace(command, true);
  }

  /** Cold diagnosis of a genuinely uncurrent source, including what the pending owner is waiting for. */
  describeStaleSource(products: readonly VirtualGeometryResidency[], trailing: boolean): string {
    const pending = this.pending;
    const productMismatch = this.current !== null && !this.matchesGenerationProducts(this.current, products);
    return `products=${productMismatch ? "changed" : "same"},trailing=${trailing},pending=${pending ? pending.tier + "/" + (pending.building ? "building" : pending.cuts.filter(Boolean).length + "/" + pending.sets.length + "cuts") : "none"}`;
  }

  private matchesGenerationProducts(
    generation: GiSceneGeneration,
    products: readonly VirtualGeometryResidency[]
  ): boolean {
    if (generation.leases.length !== products.length) {
      return false;
    }
    if (generation.products !== undefined && generation.products.length === products.length) {
      for (let i = 0; i < products.length; i++) {
        if (generation.products[i] !== products[i]) {
          return false;
        }
        const lease = generation.leases[i]!;
        const prod = products[i]!;
        if (
          !prod.publicationActive ||
          lease.productTableSlot !== prod.productTableSlot ||
          lease.productGeneration !== prod.productGeneration
        ) {
          return false;
        }
      }
      return true;
    }
    for (let i = 0; i < products.length; i++) {
      const lease = generation.leases[i]!;
      const prod = products[i]!;
      if (
        !prod.publicationActive ||
        lease.productTableSlot !== prod.productTableSlot ||
        lease.productGeneration !== prod.productGeneration
      ) {
        return false;
      }
    }
    return true;
  }

  private begin(
    command: GPUCommandContext,
    input: Parameters<GiSceneLease["frame"]>[2],
    tier: "coarse" | "fine",
    reason: "refresh" | "upgrade",
    queryBytes: number
  ): void {
    const { center, half } = input.window;
    const extent = half * 1.5;
    const window = { center, half: extent };
    const fineErrorIndex = this.fineErrorIndex;
    // The frame's own field patch may hold GpuScene's pending mutation (encoded before GI);
    // the snapshot then captures that candidate inside this same command.
    const mutation = this.scene.queryBindingsReadable() ? undefined : command;
    const source = new GeometryQueryInstanceSnapshot(this.device, this.scene, input.world, this.accounting, mutation);
    source.encode(command);
    const availableIndexBytes = Math.max(4 * 1024 * 1024, queryBytes - estimateTopReserveBytes(source.count));
    const pending: Pending = {
      tier,
      reason,
      window,
      queryBytes,
      fineErrorIndex,
      source,
      products: [...input.products],
      sets: [],
      cuts: input.products.map(() => undefined),
      selectedErrors: input.products.map(() => (tier === "coarse" ? FAR_ERROR : FINE_ERROR_LADDER[fineErrorIndex] ?? FAR_ERROR)),
      requested: input.products.map(() => false),
      building: true,
      abandoned: false
    };
    this.pending = pending;
    const domain = {
      min: [center[0] - extent, center[1] - extent, center[2] - extent] as [number, number, number],
      max: [center[0] + extent, center[1] + extent, center[2] + extent] as [number, number, number]
    };
    void Promise.all(
      input.products.map(async (product, productIndex) => ({
        product,
        set: await GeometryQueryWorkingSet.create(this.device, source, product, {
          domain,
          voxelSize: half / 8,
          errorFraction: 0,
          receiver: [...center] as [number, number, number],
          angularFootprint: 0,
          maximumBytes: Math.max(64 * 1024 * 1024, queryBytes),
          // Two-tier lease (B1 production): Gen 1 ("coarse") uses coarse coverage-error cuts
          // so cold-start GI lights up immediately from resident coarse geometry; Gen 2 ("fine")
          // picks the finest ladder error whose directory + BVH fits queryBytes BEFORE requesting
          // query pages from streaming, preventing bank-pool pollution from unbuildable cuts.
          selectCut: (descriptor, demands) => {
            if (tier === "coarse") {
              pending.selectedErrors[productIndex] = FAR_ERROR;
              return geometryQueryCut(
                descriptor,
                demands.map((demand) => ({
                  active: demand.active,
                  domain: null,
                  maximumError: COLD_ROOT_ERROR
                })),
                "coverage-error"
              );
            }
            let selected = geometryQueryCut(
              descriptor,
              demands.map((demand) => ({
                active: demand.active,
                domain: null,
                maximumError: demand.active ? FINE_ERROR_LADDER[fineErrorIndex] ?? FAR_ERROR : FAR_ERROR
              })),
              "coverage-error"
            );
            let selectedError = FINE_ERROR_LADDER[fineErrorIndex] ?? FAR_ERROR;
            for (let step = fineErrorIndex; step < FINE_ERROR_LADDER.length; step++) {
              const candidateError = FINE_ERROR_LADDER[step] ?? FAR_ERROR;
              const candidate =
                step === fineErrorIndex
                  ? selected
                  : geometryQueryCut(
                      descriptor,
                      demands.map((demand) => ({
                        active: demand.active,
                        domain: null,
                        maximumError: demand.active ? candidateError : FAR_ERROR
                      })),
                      "coverage-error"
                    );
              selected = candidate;
              selectedError = candidateError;
              if (estimateCutBudgetBytes(candidate, this.requireInlineCache) <= availableIndexBytes) {
                break;
              }
            }
            pending.selectedErrors[productIndex] = selectedError;
            return selected;
          }
        })
      }))
    ).then(
      (sets) => {
        if (pending.abandoned || this.pending !== pending || this.stopped) {
          for (const { set } of sets) {
            set.retire();
          }
          return;
        }
        pending.sets = sets;
        pending.building = false;
      },
      (error) => {
        if (pending.abandoned || this.stopped) {
          return;
        }
        if (this.pending === pending) {
          this.abandon(pending);
        }
        this.failure = error;
      }
    );
  }

  private resetCutRecovery(): void {
    this.fineErrorIndex = 0;
    this.coarseSufficient = false;
  }

  private stepDownFineCut(pending: Pending): boolean {
    if (pending.tier !== "fine") {
      return false;
    }
    let currentIndex = pending.fineErrorIndex;
    for (const error of pending.selectedErrors) {
      const idx = FINE_ERROR_LADDER.indexOf(error);
      if (idx > currentIndex) {
        currentIndex = idx;
      }
    }
    const nextIndex = currentIndex + 1;
    if (nextIndex >= FINE_ERROR_LADDER.length) {
      this.coarseSufficient = true;
      return true;
    }
    if ((FINE_ERROR_LADDER[nextIndex] ?? FAR_ERROR) >= FAR_ERROR) {
      this.coarseSufficient = true;
    }
    this.fineErrorIndex = nextIndex;
    return true;
  }

  private tryBuild(pending: Pending): void {
    if (this.pending !== pending || pending.building || this.stopped) {
      return;
    }
    const cuts = pending.cuts;
    if (cuts.some((cut) => cut === undefined)) {
      return;
    }
    const allCoarse = pending.selectedErrors.every((error) => error >= FAR_ERROR);
    if (
      pending.reason === "upgrade" &&
      pending.tier === "fine" &&
      this.current?.tier === "coarse" &&
      allCoarse
    ) {
      this.coarseSufficient = true;
      this.abandon(pending);
      return;
    }
    const topReserveBytes = estimateTopReserveBytes(pending.source.count);
    const estimatedTotalBytes = cuts.reduce(
      (total, cut) => total + estimateCutBudgetBytes(cut!, this.requireInlineCache),
      0
    );
    if (estimatedTotalBytes + topReserveBytes > pending.queryBytes && this.stepDownFineCut(pending)) {
      this.abandon(pending);
      return;
    }
    const ready = pending.sets.every(({ product }, index) => product.queryPagesAvailable(cuts[index]!.pages));
    if (!ready) {
      const streaming = this.streaming();
      if (streaming !== undefined) {
        for (let index = 0; index < pending.sets.length; index++) {
          const entry = pending.sets[index]!;
          if (entry.product.publicationActive && !entry.product.queryPagesAvailable(cuts[index]!.pages)) {
            streaming.requestQueryCut(entry.product, cuts[index]!, performance.now(), entry.set, true);
          }
        }
      }
      return;
    }
    if (pending.tier === "fine" && allCoarse) {
      this.coarseSufficient = true;
    }
    const publishedTier: "coarse" | "fine" = pending.tier === "fine" && !allCoarse ? "fine" : "coarse";
    const leases: GeometryQueryGeometryLease[] = [];
    try {
      for (let index = 0; index < pending.sets.length; index++) {
        leases.push(pending.sets[index]!.product.retainQueryGeometry(undefined, undefined, cuts[index]!));
      }
    } catch (error) {
      for (const lease of leases) {
        lease.release();
      }
      if (error instanceof RangeError && this.pending === pending && this.stepDownFineCut(pending)) {
        this.abandon(pending);
        return;
      }
      // Transient streaming candidate-state or page-retirement race: retry cleanly on the next frame.
      if (!pending.sets.every(({ product }, index) => product.queryPagesAvailable(cuts[index]!.pages))) {
        return;
      }
      throw error;
    }
    const minimumIndexBytes = leases.reduce(
      (total, lease) =>
        total +
        lease.metadataByteLength +
        lease.cut.assets.length * GI_SCENE_ASSET_BYTES +
        lease.cut.clusters.length * (2 * GI_SCENE_NODE_BYTES + (this.requireInlineCache ? 160 : 0)) +
        (this.requireInlineCache
          ? lease.cut.primitiveCount * (GI_INLINE_CACHE_BYTES_PER_PRIMITIVE + GI_CORE8_META_BYTES_PER_PRIMITIVE)
          : 0),
      0
    );
    if (minimumIndexBytes + topReserveBytes > pending.queryBytes && this.stepDownFineCut(pending)) {
      for (const lease of leases) {
        lease.release();
      }
      this.abandon(pending);
      return;
    }
    pending.building = true;
    const extent = pending.window.half;
    const center = pending.window.center;
    const domain: GiSceneQueryDomain = {
      low: [center[0] - extent, center[1] - extent, center[2] - extent],
      high: [center[0] + extent, center[1] + extent, center[2] + extent]
    };
    let leasesReleased = false;
    const releaseLeasesOnce = (): void => {
      if (leasesReleased) return;
      leasesReleased = true;
      for (const lease of leases) {
        lease.release();
      }
    };
    void (async () => {
      const transforms = await GeometryQueryTransforms.create(this.device, pending.source, this.accounting);
      if (pending.abandoned || this.pending !== pending || this.stopped) {
        transforms.destroy();
        releaseLeasesOnce();
        return;
      }
      let query: GiSceneQuery;
      try {
        query = await GiSceneQuery.create(
          this.device,
          {
            sourceSnapshot: pending.source.sourceSnapshot,
            count: pending.source.count,
            records: transforms.records,
            bounds: transforms.bounds,
            physicalSlots: pending.source.physicalSlots,
            ensureTransformsEncoded: (command) => transforms.encode(command)
          },
          leases,
          pending.queryBytes,
          undefined,
          this.accounting,
          true,
          false,
          // Clipmap-scoped lease: rays exiting the leased domain return Unknown (Anchor A3).
          domain,
          this.accountingOwner,
          this.needStandaloneTrace
        );
      } catch (error) {
        transforms.destroy();
        if (pending.abandoned || this.pending !== pending || this.stopped) {
          releaseLeasesOnce();
          return;
        }
        if (error instanceof RangeError && this.pending === pending && this.stepDownFineCut(pending)) {
          releaseLeasesOnce();
          this.abandon(pending);
          return;
        }
        throw error;
      }
      if (pending.abandoned || this.pending !== pending || this.stopped) {
        await query.retire();
        transforms.destroy();
        releaseLeasesOnce();
        return;
      }
      const previous = this.current;
      this.current = Object.freeze({
        serial: ++this.serial,
        tier: publishedTier,
        domain,
        source: pending.source,
        transforms,
        query,
        leases,
        products: pending.sets.map(({ product }) => product)
      });
      this.pending = null;
      for (const { set } of pending.sets) {
        set.retire();
      }
      // The previous generation may still be read by an in-flight frame.
      if (previous !== null) {
        this.release(previous, this.lastFence);
      }
    })().catch((error) => {
      releaseLeasesOnce();
      if (pending.abandoned || this.stopped) {
        return;
      }
      if (this.pending === pending) {
        this.abandon(pending);
      }
      this.failure = error;
    });
  }

  private abandon(pending: Pending): void {
    if (pending.abandoned) return;
    pending.abandoned = true;
    if (this.pending === pending) {
      this.pending = null;
    }
    for (const { set } of pending.sets) set.retire();
    pending.source.destroy();
  }

  /** The generation is released once the last frame that may read it completes. */
  private release(generation: GiSceneGeneration, fence: Promise<void>): void {
    const done = fence.catch(() => undefined).then(async () => {
      await generation.query.retire();
      generation.transforms.destroy();
      for (const lease of generation.leases) lease.release();
      generation.source.destroy();
    });
    this.retiring.add(done);
    void done.finally(() => this.retiring.delete(done));
  }

  /** Marks the current generation as read by `command`, so it outlives this frame. */
  observe(command: GPUCommandContext): void {
    const generation = this.current;
    if (generation === null) return;
    command.observeSubmission({ submitted: (fence) => { this.lastFence = fence; }, aborted: () => {}, failed: () => {} });
  }

  private lastFence: Promise<void> = Promise.resolve();

  async retire(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pending !== null) this.abandon(this.pending);
    if (this.current !== null) this.release(this.current, this.lastFence);
    this.current = null;
    await Promise.all(this.retiring);
  }
}
