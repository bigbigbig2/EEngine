import { HOT_RASTER_CLUSTER_WORDS } from "./ResidentClusterAbi.js";
import { geometryPageRepackedBoundBytes } from "../assets/geometry-product/ResidentClusterPage.js";
import type { GeometryPageReadPurpose } from "../assets/geometry-product/GeometryProductV1.js";
import type { GeometryMeshSdfSourceV1 } from "../assets/geometry-product/GeometryMeshSdfSourceV1.js";
import { residentGroupDirectory } from "../assets/geometry-product/GeometryControlIndex.js";
import type { GeometryTraversalAsset } from "../assets/geometry-product/GeometryControlIndex.js";
import {
  geometryResidencyDirectory,
  type GeometryResidencyDirectory
} from "../assets/geometry-product/GeometryResidencyDirectory.js";
import { geometryRootDirectory } from "../assets/geometry-product/GeometryRootDirectory.js";
import {
  GeometryGroupReadiness,
  GEOMETRY_GROUP_EFFECTIVE,
  geometryGroupReadinessBytes
} from "./GeometryGroupReadiness.js";
import { geometryQueryDirectorySegments } from "./GeometryQueryDirectory.js";
import { geometryQueryCut, type GeometryQueryCut } from "./GeometryQueryCut.js";
import { readGeometrySolidTopology, type GeometrySolidTopology } from "./GeometrySolidTopology.js";
import { Signal } from "../core/Signal.js";
import {
  OEGPACK_V4_PAGE_BYTES,
  hierarchyNodeChildCountV4,
  hierarchyNodeChildStartV4,
  hierarchyNodeGroupIdV4,
  hierarchyNodeIsGroupV4
} from "../assets/GeometryAbiV4.js";
import {
  assertGeometryProductDescriptorV1,
  decodeGeometryProductPageRecordV1,
  GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE,
  isPageIntegrityPreverifiedV1,
  snapshotUnverifiedGeometryPageV1,
  snapshotGeometryProductSourceV1,
  type GeometryProductDescriptorV1,
  type GeometryPageProductV1,
  type GeometryProductRevisionSourceV1
} from "../assets/geometry-product/GeometryProductV1.js";
import {
  GEOMETRY_PAGE_LOCATION_NON_RESIDENT,
  GEOMETRY_PAGE_LOCATION_PINNED,
  GEOMETRY_PAGE_LOCATION_RESIDENT,
  GEOMETRY_PAGE_LOCATION_STRIDE,
  GEOMETRY_PRODUCT_METADATA_HEAP_HEADER_BYTES_V1,
  GEOMETRY_PRODUCT_TABLE_FLAG_ACTIVE_V1,
  packGeometryProductAssetReferenceV1,
  packGeometryProductMetadataHeapHeaderV1,
  packGeometryProductTableRecordV1,
  encodeGeometryProductGpuLocationV1
} from "./GeometryProductGpuAbiV1.js";
import {
  prepareProductResidentAttributes,
  geometryQueryContentHash,
  preparedResidentPage,
  prepareResidentDrawPage,
  releasePreparedPage,
  type ProductResidentPage
} from "../assets/geometry-product/GeometryProductResidentAttributes.js";
import {
  geometryProductGpuBudgetEvidence,
  reserveGeometryProductMetadataBytes
} from "./GeometryProductGpuBudget.js";
import { GeometryProductBytePool, type GeometryPageLease, type GeometryPageAllocationRequest } from "./GeometryProductBytePool.js";
import type { GeometryReplacementCandidate } from "./GeometryResidencyPolicy.js";
import {
  GEOMETRY_PAGE_DEMAND_FLAG_CURRENT_VIEW_MISSING,
  GEOMETRY_PAGE_DEMAND_FLAG_SHADOW,
  GEOMETRY_PAGE_DEMAND_FLAG_PREDICTIVE
} from "./GeometryPageDemandAbiV1.js";
import { geometryPagePayloadBytes } from "../assets/geometry-product/GeometryPagePayload.js";
import {
  validateGeometryQueryIndex,
  verifyGeometryQueryIndexContent,
  verifyGeometryQueryPage,
  geometryQueryIndex
} from "../assets/geometry-product/GeometryQueryProduct.js";

const queryCpuLedgers = new WeakMap<GPUDevice, { bytes: number }>();
const QUERY_CPU_CAPACITY_BYTES = 64 * 1024 * 1024;
import {
  GeometryRefineInfluenceV1,
  GEOMETRY_REFINE_INFLUENCE_FLOATS
} from "../assets/geometry-product/GeometryRefineInfluenceV1.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { BufferUploadRegion } from "../framegraph/BufferUploadPlan.js";
import type { GeometryPagePublicationHintV1 } from "./GeometryPageScheduler.js";
import {
  selectGeometryProductResidencyProfileV1,
  type GeometryProductResidencyProfileOptionsV1,
  type GeometryProductResidencyProfilePlanV1
} from "./GeometryProductResidencyProfile.js";
export {
  GEOMETRY_PAGE_LOCATION_NON_RESIDENT,
  GEOMETRY_PAGE_LOCATION_PINNED,
  GEOMETRY_PAGE_LOCATION_RESIDENT,
  GEOMETRY_PAGE_LOCATION_STRIDE
} from "./GeometryProductGpuAbiV1.js";

export interface GeometryPageLocationV1 {
  readonly descriptorFirst?: number;
  readonly descriptorCount?: number;
  readonly descriptorGeneration?: number;
  readonly bankIndex: number;
  readonly byteOffset: number;
  readonly payloadBytes: number;
  readonly productGeneration: number;
  readonly flags: number;
  readonly repackedGroupOffsets?: Uint32Array;
  readonly repackedGroupBytes?: Uint32Array;
}

/** Immutable physical addresses for derived geometry consumers. The caller
 * releases only after its final GPU consumer fence succeeds. No directory or
 * payload copy is made; Product replacement does not retarget this snapshot. */
export interface GeometryQueryPageLease {
  readonly valid: boolean;
  readonly productTableSlot: number;
  readonly productGeneration: number;
  readonly bindingEpoch: number;
  readonly banks: readonly GPUBuffer[];
  readonly pages: readonly {
    readonly pageId: number;
    readonly location: GeometryPageLocationV1;
  }[];
  readonly retainedPageCount?: number;
  release(): void;
  /** A rejected fence poisons validity but never grants physical reuse. */
  releaseAfter(completion: PromiseLike<void>): Promise<void>;
  /** After a successful consumer fence, drop pages no longer read by that
   * consumer. The immutable directory/bank generation remains retained. */
  releaseUnusedPages?(retainedPageIds: ReadonlySet<number>): void;
}

/** Geometry-owned immutable query directory over retained shared payload.
 * Metadata is copied once per snapshot; vertices/indices remain in the original
 * bank generation. Release only after the final query consumer has completed. */
export interface GeometryQueryGeometryLease extends GeometryQueryPageLease {
  readonly cut: GeometryQueryCut;
  /** GpuScene addresses the shared multi-Product metadata asset domain. */
  readonly assetReferenceBegin: number;
  readonly metadataByteLength: number;
  readonly queryPrimitiveCount: number;
  readonly segments: readonly GeometryQueryGeometrySegment[];
}

export interface GeometryQueryGeometrySegment {
  readonly metadata: GPUBuffer;
  readonly queryTrianglePrefixWordOffset: number;
  readonly queryAssets: readonly {
    readonly cutBegin: number;
    readonly cutCount: number;
    readonly primitiveBegin: number;
    readonly primitiveCount: number;
  }[];
}

/** One asset's conservative changed object-space region for the frame that
 * carries `revision`. Produced when a page publishes or retires. */
export interface GeometryResidencyInfluenceV1 {
  readonly assetIndex: number;
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly revision: number;
  /** Dominates every tightened region for this asset/revision. */
  readonly fullAsset?: boolean;
}

interface GeometryPublication {
  readonly command: GPUCommandContext;
  readonly pageIds: readonly number[];
  readonly retiringPageIds: readonly number[];
  readonly nextRevision: number;
  readonly candidateAssetRevisions: Uint32Array;
  readonly influences: readonly GeometryResidencyInfluenceV1[];
  readonly cost: GeometryMetadataPublicationCost;
}

export interface GeometryMetadataPublicationCost {
  readonly payloadBytes: number;
  readonly metadataBytes: number;
  readonly metadataRegions: number;
  readonly effectiveGroups: number;
  readonly retiredPages: number;
}

export interface GeometryMetadataPublicationBudget {
  readonly maxBytes: number;
  readonly maxRegions: number;
  readonly allowOversize: boolean;
}

export interface VirtualGeometryResidencyEvidenceV1 {
  readonly queryCpuBytes: number;
  readonly queryRootBytes: number;
  readonly groupReadinessBytes: number;
  readonly querySnapshots: number;
  readonly queryPages: number;
  readonly queryRetainedBytes: number;
  readonly residencyProfile: GeometryProductResidencyProfilePlanV1["profile"];
  readonly profileBankBytes: number;
  readonly profileCapacityBytes: number;
  readonly productGeneration: number;
  readonly offeredRevisions: number;
  readonly admittedRevisions: number;
  readonly activeRevisions: number;
  readonly failedRevisions: number;
  readonly requestedPages: number;
  readonly residentPages: number;
  /** Hidden payload slots: reserved and filled, not yet addressable by consumers. */
  readonly stagedPages: number;
  readonly stagedBytes: number;
  readonly pinnedPages: number;
  readonly residentBytes: number;
  readonly retiringBytes: number;
  /** Current authored bytes; not cumulative upload traffic, page padding, or OS residency. */
  readonly residentPayloadBytes: number;
  readonly retiringPayloadBytes: number;
  readonly residentInternalSlackBytes: number;
  /** Asset residency changes whose changed region could be tightened. */
  readonly influenceAssets: number;
  /** Asset residency changes that had to keep conservative whole-instance
   * damage because the refine relation could not be proven. */
  readonly influenceFallbacks: number;
  readonly refineInfluenceGroups: number;
  readonly refineInfluenceOverflowed: boolean;
  readonly totalPages: number;
  readonly evictedPages: number;
  /** Retired pages that no GPU traversal ever reported as used (wasted reads). */
  readonly retiredNeverUsedPages: number;
  /** Resident pages not yet reported as used by any traversal. */
  readonly residentNeverUsedPages: number;
  readonly uploadedBytes: number;
  readonly bankCount: number;
  readonly leaseCapacity: number;
  readonly allocatorCpuBytes: number;
  readonly allocationFailure: string;
  readonly residentClusters?: ReturnType<import("./ResidentClusterHeap.js").ResidentClusterHeap["evidence"]>;
  readonly invalidGeneration: number;
  readonly failedPages: number;
  readonly retiringPages: number;
  readonly retirementError: string | null;
  readonly metadataBytes: number;
  readonly allocatedCapacityBytes: number;
  readonly sharedBankCapacityBytes: number;
  readonly globalAllocatedCapacityBytes: number;
  readonly globalMetadataBytes: number;
  readonly globalTotalCapacityBytes: number;
  readonly globalPeakCapacityBytes: number;
  readonly globalCapacityLimitBytes: number;
  readonly globalMetadataLimitBytes: number;
  readonly averagePageLifetimeFrames: number;
  readonly averagePageLifetimeMs: number;
  readonly reloads: number;
  readonly shortTermRerequests: number;
  readonly thrashBytes: number;
}

export interface VirtualGeometryResidencyOptionsV1 extends GeometryProductResidencyProfileOptionsV1 {
  /** Shared device CPU Query roots/pages. Omitted preserves the 64 MiB default. */
  readonly queryCpuBytes?: number;
  /** Shared Product admission defers roots to per-asset leases. */
  readonly metadataOnly?: boolean;
  /** Scene directory owns GPU metadata; this owner retains CPU source and pages. */
  readonly directory?: GeometryProductPageLocationSinkV1;
  /** Internal preparation notification, not permission to consume GPU pages. */
  readonly onMetadataReady?: (owner: VirtualGeometryResidency) => void;
}

export interface GeometryProductGpuBindingsV1 {
  readonly traversalAsset: (geometrySlot: number) => GeometryTraversalAsset | undefined;
  /** Current admitted render coordinate certificate. Undefined means use full view. */
  readonly certifiedRenderBounds?: (geometrySlot:number)=>readonly number[]|undefined;
  readonly residentClusters: GPUBuffer;
  /** Captured by prepared-resource keys; every capacity candidate gets a unique epoch. */
  readonly bindingEpoch: string;
  readonly productTableSlot: number;
  readonly productGeneration: number;
  /** Number of Product-local pages used to size the frame demand mask. */
  readonly pageCount: number;
  readonly metadata: GPUBuffer;
  readonly metadataByteLength: number;
  readonly productTableByteOffset: number;
  readonly pageLocationByteOffset: number;
  /** Alias of metadata; record begins at productTableByteOffset. */
  readonly productTable: GPUBuffer;
  readonly banks: readonly GPUBuffer[];
}

/** Optional scene-level metadata owner used by the multi-Product renderer. */
export interface GeometryProductPageLocationSinkV1 {
  bindings(): GeometryProductGpuBindingsV1;
  waitForPublication?(signal?: AbortSignal): Promise<void>;
  groupFlagsAddress(
    productTableSlot: number,
    productGeneration: number,
    groupId: number
  ): { readonly buffer: GPUBuffer; readonly byteOffset: number } | undefined;
  assetReferenceBegin(productTableSlot: number, productGeneration: number): number;
  /** Frame-ordered directory address for one page location. Undefined when the
   * slot/generation is no longer current, in which case the page stays staged. */
  pageLocationAddress(
    productTableSlot: number,
    productGeneration: number,
    pageId: number
  ): { readonly buffer: GPUBuffer; readonly byteOffset: number } | undefined;
  /** Immediate publication used only by the Product admission transaction. */
  publishPageLocation(
    productTableSlot: number,
    productGeneration: number,
    pageId: number,
    location: GeometryPageLocationV1 | undefined
  ): void;
}

interface MetadataLayout {
  readonly byteLength: number;
  readonly productTable: number;
  readonly productRecord: number;
  readonly productCapacity: number;
  readonly assetReferences: number;
  readonly assetRecords: number;
  readonly rootNodeIds: number;
  readonly hierarchyNodes: number;
  readonly groupDirectory: number;
  readonly pageLocations: number;
  readonly vertexFormats: number;
}
interface PageEvictionHistory {
  residentSince: number;
  residentSinceFrame: number;
  lastUsed: number;
  lastUsedFrame: number;
  demandFrequency: number;
  visibleFrequency: number;
  lastFeedbackFrame: number;
  predictedUntil: number;
  refetchCost: number;
  lastEvicted: number;
  rerequestNoted: boolean;
  reloads: number;
  bidSpan: number;
  currentBid: number;
  previousBid: number;
}
// Policy time is normalized to 60 Hz. Frame identities below still certify
// completed feedback and submission ownership; they are never policy clocks.
const EVICTION_HYSTERESIS_FRAMES = 8;
const EVICTION_THRASH_WINDOW_FRAMES = 60;
const RESIDENCY_BID_SPAN_TICKS = 120;

export interface GeometryResidencyReplacementCandidate extends GeometryReplacementCandidate {
  readonly residency: VirtualGeometryResidency;
  readonly lease: GeometryPageLease;
}

/** Product-owned bootstrap admission and decoded-page heap. Later demand/eviction extends this owner. */
export class VirtualGeometryResidency {
  readonly #readiness: GeometryGroupReadiness;
  get traversalBounds() {
    return this.#readiness.traversal;
  }
  #contentRevision = 0;
  #candidateState?: GeometryPublication;
  readonly #assetContentRevisions: Uint32Array;
  readonly #pageAssetOffsets: Uint32Array;
  readonly #pageAssetIndices: Uint32Array;
  get contentRevision(): number {
    return this.#candidateState?.nextRevision ?? this.#contentRevision;
  }
  /** Complete authored asset identity; content stamps change only on actual page publication/revocation. */
  get assetContentRevisions(): Readonly<Uint32Array> {
    return this.#candidateState?.candidateAssetRevisions ?? this.#assetContentRevisions;
  }
  get assetReferenceBegin(): number {
    return this.#pageLocationSink?.assetReferenceBegin(this.#productTableSlot, this.#productGeneration) ?? 0;
  }
  /**
   * GI P2-2: the Product's mesh SDF from its revision source, or null when the producer has
   * none. Host data only; the GI SDF world owns every GPU copy.
   */
  openMeshSdf(signal?: AbortSignal): Promise<GeometryMeshSdfSourceV1 | null> {
    const open = this.#source.openMeshSdf;
    return open === undefined ? Promise.resolve(null) : open.call(this.#source, signal);
  }
  /** CPU source registration follows publication; GPU retirement remains fenced. */
  readonly publicationChanged = new Signal<"active" | "inactive" | "destroyed">();
  readonly workChanged = new Signal<void>();
  readonly contentChanged = new Signal<void>();
  #bytePool: GeometryProductBytePool | undefined;
  #removePoolListener?: () => void;
  readonly #releaseReservations: Array<() => void> = [];
  readonly #pageLocations = new Map<number, GeometryPageLocationV1>();
  // Monotonic: even aborted/retired pages which could not be certified keep this asset conservative.
  readonly #certifiedRenderBounds = new Map<number,readonly number[]|null>();
  /** Reserved, payload-complete, still unreachable: the address table is only
   * advanced by a committed frame publication. */
  readonly #stagedPages = new Map<
    number,
    {
      readonly page: GeometryPageProductV1;
      readonly location: GeometryPageLocationV1;
      readonly stagedAtMs: number;
      readonly uploadBytes: number;
    }
  >();
  readonly #retiringLocations = new Map<number, GeometryPageLocationV1>();
  readonly #requestedRetirements = new Set<number>();
  readonly #pageLeases = new Map<number, GeometryPageLease>();
  readonly #queryPages = new Map<number, { references: number; readonly allocation: GeometryPageLease }>();
  readonly #queryLeaseReleases = new Set<() => void>();
  #queryTeardown = false;
  #recoverySourceTransferred = false;
  readonly #completedRetirements = new Set<number>();
  readonly #preparedPages = new WeakMap<GeometryPageProductV1, ProductResidentPage>();
  readonly #pagePayloadBytes = new Map<number, number>();
  readonly #pageLastUsed = new Map<number, number>();
  #retiredNeverUsed = 0;
  readonly #pageHistory = new Map<number, PageEvictionHistory>();
  readonly #residencyDirectory: GeometryResidencyDirectory;
  readonly #groupLocations = new Map<number, GeometryPageLocationV1 & { readonly byteOffset: number }>();
  /** group id -> owning asset, built once from the descriptor asset ranges. */

  /** Reverse refine index: per fine group, the union AABB of its coarse parents. */
  readonly #refineInfluence: GeometryRefineInfluenceV1;
  /** Compact validated bounds, not payload bytes. Evaluate the reverse index at
   * publication/retirement, after later coarse pages may have added parents. */
  readonly #pageInfluence = new Map<number, ProductResidentPage>();
  #queryRootBytes = 0;
  #queryCpuBytes = 0;
  #queryCpuLimit = QUERY_CPU_CAPACITY_BYTES;
  /** Asset changes whose tighten bounds are waiting for the frame that carries
   * their content revision. Drained by the VSM damage owner. */
  readonly #pendingInfluences = new Map<number, GeometryResidencyInfluenceV1>();
  #retirementError: string | null = null;
  #influenceAssets = 0;
  #influenceFallbacks = 0;
  readonly #descriptor: GeometryProductDescriptorV1;
  readonly #source: GeometryProductRevisionSourceV1;
  readonly #productGeneration: number;
  readonly #productTableSlot: number;
  readonly #metadata: GPUBuffer | undefined;
  readonly #metadataLayout: MetadataLayout;
  readonly #residencyProfile: GeometryProductResidencyProfilePlanV1;
  readonly #signal?: AbortSignal;
  #destroyed = false;
  #uploadedBytes = 0;
  #evictedPages = 0;
  #failedPages = 0;
  #activePublication = false;
  #frameClock = 0;
  #lifetimeFrames = 0;
  #lifetimeTicks = 0;
  #policyTick = 0;
  #policyOriginMs: number | undefined;
  #reloads = 0;
  #shortTermRerequests = 0;
  #thrashBytes = 0;
  #pageLocationSink: GeometryProductPageLocationSinkV1 | undefined;
  #standaloneBankBytes = 0;
  #metadataOnly = false;
  #activationTail: Promise<void> = Promise.resolve();
  readonly #activationRefs = new Map<number, number>();
  readonly #activatingPages = new Set<number>();
  readonly #assetRefs = new Map<number, number>();
  readonly #retirementWaiters = new Map<
    number,
    {
      promise: Promise<void>;
      resolve(): void;
      reject(error: unknown): void;
    }
  >();

  private constructor(
    readonly device: GPUDevice,
    source: GeometryProductRevisionSourceV1,
    productGeneration: number,
    productTableSlot: number,
    profile: GeometryProductResidencyProfilePlanV1,
    signal?: AbortSignal,
    directory?: GeometryProductPageLocationSinkV1
  ) {
    this.#source = source;
    this.#descriptor = source.descriptor;
    this.#readiness = new GeometryGroupReadiness(source.descriptor);
    this.#productGeneration = productGeneration;
    this.#productTableSlot = productTableSlot;
    this.#residencyProfile = profile;
    this.#signal = signal;
    this.#residencyDirectory = geometryResidencyDirectory(source.descriptor);
    const assetCount = source.descriptor.assetRecords.byteLength / 128;
    const groupCount = source.descriptor.groupDirectory.byteLength / 16;
    this.#assetContentRevisions = new Uint32Array(assetCount);
    /** group id -> owning asset; refine damage must be reported per asset. */
    this.#refineInfluence = new GeometryRefineInfluenceV1(Math.min(1 << 20, Math.max(1024, groupCount)));
    this.#pageAssetOffsets = this.#residencyDirectory.pageAssetOffsets;
    this.#pageAssetIndices = this.#residencyDirectory.pageAssets;
    this.#metadataLayout = metadataLayout(source.descriptor, productTableSlot);
    this.#pageLocationSink = directory;
    if (directory !== undefined) {
      return;
    }
    if (
      this.#metadataLayout.byteLength > device.limits.maxBufferSize ||
      this.#metadataLayout.byteLength > device.limits.maxStorageBufferBindingSize
    )
      throw new RangeError("Geometry Product metadata heap exceeds the negotiated storage-buffer limit");
    const metadataSize = Math.max(4, Math.ceil(this.#metadataLayout.byteLength / 4) * 4);
    const releaseMetadata = reserveGeometryProductMetadataBytes(device, metadataSize);
    try {
      this.#metadata = createStorageBuffer(device, "EEngine Geometry Product V1 metadata heap", metadataSize);
      this.#releaseReservations.push(releaseMetadata);
    } catch (error) {
      releaseMetadata();
      throw error;
    }
    try {
      const initial = buildMetadataHeap(
        source.descriptor,
        this.#metadataLayout,
        productGeneration,
        productTableSlot,
        assetCount,
        profile.initialBankBytes
      );
      device.queue.writeBuffer(this.#metadata, 0, initial);
    } catch (error) {
      this.#metadata?.destroy();
      this.#releaseReservations.pop()?.();
      throw error;
    }
  }

  static async create(
    device: GPUDevice,
    source: GeometryProductRevisionSourceV1,
    productGeneration = 1,
    productTableSlot = 0,
    signal?: AbortSignal,
    options: VirtualGeometryResidencyOptionsV1 = {}
  ): Promise<VirtualGeometryResidency> {
    let owner: VirtualGeometryResidency | undefined;
    const cancel = () => owner?.destroy();
    try {
      if (signal?.aborted) throw signal.reason ?? new Error("Geometry Product admission was cancelled");
      assertGeometryProductDescriptorV1(source.descriptor);
      source = snapshotGeometryProductSourceV1(source);
      const query = geometryQueryIndex(source.descriptor);
      await verifyGeometryQueryIndexContent(query);
      signal?.throwIfAborted();
      const indexBytes =
        query.bytes.byteLength +
        query.incomingOffsets.byteLength +
        query.incomingClusters.byteLength +
        query.roots.byteLength;
      const queryLimit = options.queryCpuBytes ?? QUERY_CPU_CAPACITY_BYTES;
      if (!Number.isSafeInteger(queryLimit) || queryLimit < 1 || queryLimit > 8 * 1024 ** 3) {
        throw new RangeError("Query CPU budget must be in 1 byte..8 GiB");
      }
      const queryRootBytes =
        indexBytes +
        geometryGroupReadinessBytes(source.descriptor) +
        geometryRootDirectory(source.descriptor).assets.byteLength +
        geometryRootDirectory(source.descriptor).ids.byteLength +
        geometryResidencyDirectory(source.descriptor).byteLength;
      if (queryRootBytes > queryLimit - (queryCpuLedgers.get(device)?.bytes ?? 0)) {
        throw new RangeError(
          "Geometry query CPU working set exceeds its configured shared admission capacity"
        );
      }
      if (!Number.isInteger(productGeneration) || productGeneration <= 0 || productGeneration === 0xffffffff)
        throw new RangeError("productGeneration must be a non-zero u32");
      if (!Number.isInteger(productTableSlot) || productTableSlot < 0 || productTableSlot >= 0xffffffff)
        throw new RangeError("productTableSlot must be a valid u32");
      const profile = selectGeometryProductResidencyProfileV1(
        {
          maxBufferSize: Number(device.limits.maxBufferSize),
          maxStorageBufferBindingSize: Number(device.limits.maxStorageBufferBindingSize),
          maxStorageBuffersPerShaderStage: Number(device.limits.maxStorageBuffersPerShaderStage ?? 16)
        },
        options
      );
      if (!profile.enabled)
        throw new RangeError(`Geometry Product residency is unavailable: ${profile.reason}`);
      owner = new VirtualGeometryResidency(
        device,
        source,
        productGeneration,
        productTableSlot,
        profile,
        signal,
        options.directory
      );
      owner.#queryRootBytes = queryRootBytes;
      owner.#queryCpuLimit = queryLimit;
      owner.#reserveQueryCpu(owner.#queryRootBytes);
      // Replaced Products can remain alive only through a query snapshot. They
      // no longer occur in the runtime's current directory at device loss.
      const weakOwner = new WeakRef(owner);
      void device.lost?.then(() => weakOwner.deref()?.abandonForDeviceLoss());
      signal?.addEventListener("abort", cancel, { once: true });
      options.onMetadataReady?.(owner);
      owner.#metadataOnly = options.metadataOnly ?? false;
      const pages = owner.#metadataOnly ? [] : [...source.descriptor.activationPageIds];
      for (const page of pages) owner.#activationRefs.set(page, 1);
      await owner.#fillActivationCut(pages);
      return owner;
    } catch (error) {
      if (owner) owner.destroy();
      else source.release();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  async #fillActivationCut(requested: readonly number[], signal = this.#signal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#candidateState?.retiringPageIds.some((page) => requested.includes(page))) {
      this.#candidateState.command.abort(new Error("Asset activation retained a retiring root"));
    }
    for (const page of requested) {
      this.#requestedRetirements.delete(page);
      const retirement = this.#retirementWaiters.get(page);
      if (retirement) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            signal?.removeEventListener("abort", abort);
            reject(signal?.reason);
          };
          signal?.addEventListener("abort", abort, { once: true });
          void retirement.promise.then(
            () => {
              signal?.removeEventListener("abort", abort);
              resolve();
            },
            (error) => {
              signal?.removeEventListener("abort", abort);
              reject(error);
            }
          );
          if (signal?.aborted) abort();
        });
      }
      if (this.#stagedPages.has(page)) this.releaseStagedPages([page]);
    }
    signal?.throwIfAborted();
    if (this.#destroyed) throw new Error("Geometry Product is destroyed");
    const pages = requested.filter((page) => !this.#pageLocations.has(page));
    for (const page of pages) this.#activatingPages.add(page);
    let publishing = false;
    try {
      // All revisions bind the same four bank objects. Global slot ownership
      // prevents new/old Product overlap while keeping refinement bindings fixed.
      this.#bytePool ??= GeometryProductBytePool.retain(this.device, {
        ...this.#residencyProfile,
        initialBankBytes: Math.min(
          this.#residencyProfile.bankBytes,
          Math.max(
            this.#residencyProfile.initialBankBytes,
            initialPageBankBytes(this.#descriptor, requested, this.#residencyProfile.bankCount)
          )
        )
      });
      if (this.#metadata !== undefined && !this.#removePoolListener)
        this.#removePoolListener = this.#bytePool.onBindings((command, bankBytes) => {
          if (this.#metadata !== undefined && bankBytes !== this.#standaloneBankBytes) {
            command.uploadRegions([
              {
                destination: this.#metadata,
                destinationOffset: 48,
                bytes: new Uint8Array(new Uint32Array([bankBytes]).buffer)
              }
            ]);
            command.observeSubmission({
              submitted: () => {
                this.#standaloneBankBytes = bankBytes;
              },
              aborted: () => {},
              failed: (error) => {
                this.#retirementError = String(error);
              }
            });
          }
        });
      const activation = await this.#bytePool.reserveActivation(
        pages.map((pageId) => geometryPageRepackedBoundBytes(this.#descriptor, pageId)),
        signal,
        (leases) => {
          for (let index = 0; index < pages.length; index++) {
            this.#pageLeases.set(pages[index]!, leases[index]!);
          }
        }
      );
      const unowned = new Set(activation);
      const pendingLocations = new Map<number, GeometryPageLocationV1>();
      // Admission owns reserved intervals even while asynchronous IO is pending.
      // Teardown must be able to return them before the source promise settles.
      this.#standaloneBankBytes = this.#bytePool.bankBytes;
      if (this.#metadata !== undefined) {
        this.device.queue.writeBuffer(this.#metadata, 48, new Uint32Array([this.#bytePool.bankBytes]));
      }
      let prefetchedPages: (GeometryPageProductV1 | undefined)[] | undefined;
      // At most 12 MiB encoded G/Q and 32 MiB ready/snapshot storage even for
      // maximum pages, within the shared preparation owner's hard byte limits.
      const bootstrapBatchPages = 16;
      try {
        signal?.throwIfAborted();
        for (let index = 0; index < pages.length; index++) {
          if (this.#source.readPages !== undefined && index % bootstrapBatchPages === 0) {
            try {
              prefetchedPages = [
                ...(await this.#source.readPages(
                  pages.slice(index, index + bootstrapBatchPages),
                  signal,
                  0,
                  "render"
                ))
              ];
            } catch (error) {
              this.#failedPages++;
              throw error;
            }
          }
          if (signal?.aborted) throw signal.reason ?? new Error("Geometry Product admission was cancelled");
          const pageId = pages[index]!;
          const lease = activation[index]!;
          let page: GeometryPageProductV1 | undefined;
          try {
            page = snapshotUnverifiedGeometryPageV1(
              prefetchedPages !== undefined
                ? prefetchedPages[index % bootstrapBatchPages]!
                : await this.#source.readPage(pageId, signal, 0, "render")
            );
            if (signal?.aborted) throw signal.reason ?? new Error("Geometry Product admission was cancelled");
            if (page.queryBytes !== undefined)
              await verifyGeometryQueryPage(this.#descriptor, pageId, page.queryBytes);
            const expected = decodeGeometryProductPageRecordV1(this.#descriptor, pageId);
            if (
              page.productId.length !== 32 ||
              !sameBytes(page.productId, this.#descriptor.productId) ||
              page.revision !== this.#descriptor.revision ||
              page.pageId !== pageId ||
              page.bytes.byteLength !== geometryPagePayloadBytes(this.#descriptor, page.pageId) ||
              !sameBytes(page.decodedHash128, expected.decodedHash128)
            )
              throw new Error(`page ${pageId} returned an invalid Product key, identity or size`);
            if (!isPageIntegrityPreverifiedV1(page)) {
              if (page.decodedPageHash128?.byteLength !== 16) {
                throw new Error(`page ${pageId} integrity digest is missing`);
              }
              const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", page.bytes));
              if (!sameBytes(digest.subarray(0, 16), page.decodedPageHash128))
                throw new Error(`page ${pageId} integrity hash mismatch`);
            }
            while (this.#bytePool.frozen) {
              await this.#bytePool.waitForGrowth(signal);
            }
            await this.preparePageForUpload(page);
            const location = this.#writeResidentPage(
              page,
              lease,
              GEOMETRY_PAGE_LOCATION_RESIDENT | (this.#metadataOnly ? 0 : GEOMETRY_PAGE_LOCATION_PINNED)
            );
            unowned.delete(lease);
            pendingLocations.set(pageId, location);
            if (prefetchedPages) {
              prefetchedPages[index % bootstrapBatchPages] = undefined;
            }
          } catch (error) {
            this.#failedPages++;
            throw error;
          } finally {
            if (page) releasePreparedPage(page);
          }
        }
      } finally {
        for (let index = 0; index < pages.length; index++) {
          const lease = activation[index]!;
          const pageId = pages[index]!;
          if (unowned.has(lease) && this.#pageLeases.get(pageId) === lease) {
            this.#bytePool!.release(lease);
            this.#pageLeases.delete(pageId);
          }
        }
        for (const page of prefetchedPages ?? []) {
          if (page) {
            releasePreparedPage(page);
          }
        }
      }
      await this.#pageLocationSink?.waitForPublication?.(signal);
      signal?.throwIfAborted();
      if (this.#destroyed) throw new Error("Geometry Product was destroyed during asset activation");
      if (pages.length && this.#candidateState) {
        this.#candidateState.command.abort(new Error("Asset activation superseded pending page mappings"));
      }
      if (pages.length && this.#activePublication && this.#contentRevision >= 0xfffffffe) {
        throw new RangeError("Geometry content revision exhausted");
      }
      const readiness = this.#readiness.plan(pages, []);
      publishing = true;
      readiness.commit();
      for (const [page, location] of pendingLocations) {
        this.#pageLocations.set(page, location);
        this.#pageLastUsed.set(page, 0);
        this.#onResident(page);
      }
      const directory = new DataView(
        this.#descriptor.groupDirectory.buffer,
        this.#descriptor.groupDirectory.byteOffset,
        this.#descriptor.groupDirectory.byteLength
      );
      // Payload writes above precede every location/ready publication on the same
      // queue. Newly activated assets cannot enter Scene rows until this returns.
      for (const page of pages) {
        const location = this.#pageLocations.get(page)!;
        this.#publishGroupsForPage(page, location);
        if (this.#pageLocationSink) {
          this.#pageLocationSink.publishPageLocation(
            this.#productTableSlot,
            this.#productGeneration,
            page,
            location
          );
        } else if (this.#metadata) {
          this.device.queue.writeBuffer(
            this.#metadata,
            this.#metadataLayout.pageLocations + page * GEOMETRY_PAGE_LOCATION_STRIDE,
            encodeGeometryProductGpuLocationV1(location)
          );
        }
      }
      for (const [group, ready] of readiness.changed) {
        const address =
          this.#pageLocationSink?.groupFlagsAddress(this.#productTableSlot, this.#productGeneration, group) ??
          (this.#metadata
            ? { buffer: this.#metadata, byteOffset: this.#metadataLayout.groupDirectory + group * 96 + 12 }
            : undefined);
        if (address)
          this.device.queue.writeBuffer(
            address.buffer,
            address.byteOffset,
            new Uint32Array([
              directory.getUint32(group * 16 + 12, true) | (ready ? GEOMETRY_GROUP_EFFECTIVE : 0)
            ])
          );
      }
      if (pages.length && this.#activePublication) {
        this.#contentRevision++;
        const affected = new Set<number>();
        const records = new DataView(
          this.#descriptor.assetRecords.buffer,
          this.#descriptor.assetRecords.byteOffset,
          this.#descriptor.assetRecords.byteLength
        );
        for (const page of pages) {
          for (let at = this.#pageAssetOffsets[page]!; at < this.#pageAssetOffsets[page + 1]!; at++) {
            affected.add(this.#pageAssetIndices[at]!);
          }
        }
        for (const asset of affected) {
          this.#assetContentRevisions[asset] = this.#contentRevision;
          mergeGeometryInfluence(this.#pendingInfluences, {
            assetIndex: asset,
            revision: this.#contentRevision,
            fullAsset: true,
            min: [
              records.getFloat32(asset * 128 + 48, true),
              records.getFloat32(asset * 128 + 52, true),
              records.getFloat32(asset * 128 + 56, true)
            ],
            max: [
              records.getFloat32(asset * 128 + 60, true),
              records.getFloat32(asset * 128 + 64, true),
              records.getFloat32(asset * 128 + 68, true)
            ]
          });
        }
        this.contentChanged.emit();
      }
      signal?.throwIfAborted();
    } catch (error) {
      if (!publishing) {
        for (const page of pages) {
          this.#releaseQueryPage(page);
          const lease = this.#pageLeases.get(page);
          if (lease) {
            this.#bytePool!.release(lease);
            this.#pageLeases.delete(page);
          }
          this.#pagePayloadBytes.delete(page);
        }
      } else {
        // A queue failure after publication starts never permits hidden-slot
        // rollback/reuse. The next normal revocation/fence or teardown owns it.
        this.#retirementError = String(error);
      }
      throw error;
    } finally {
      for (const page of pages) this.#activatingPages.delete(page);
    }
  }

  /** Metadata is shared; each Model retains only its complete asset root cuts.
   * Cancellation rolls back its references, never a sibling's source or pins.
   * Call release only after the last publication/query consumer fence. */
  async retainAssets(assets: readonly number[], signal?: AbortSignal, exact = false): Promise<() => void> {
    if (this.#destroyed) throw new Error("Geometry Product is destroyed");
    const unique = [...new Set(assets)];
    const records = new DataView(
      this.#descriptor.assetRecords.buffer,
      this.#descriptor.assetRecords.byteOffset,
      this.#descriptor.assetRecords.byteLength
    );
    const pages = new Set<number>();
    // Metadata-only admission deliberately defers activation. A BLEND lease
    // must pin its exact render cut here, including reactivation from idle,
    // rather than relying on the source's eager activationPageIds policy.
    if (exact) {
      const groups = new DataView(
        this.#descriptor.groupDirectory.buffer,
        this.#descriptor.groupDirectory.byteOffset,
        this.#descriptor.groupDirectory.byteLength
      );
      for (let group = 0; group < groups.byteLength / 16; group++) {
        pages.add(groups.getUint32(group * 16, true));
      }
    }
    for (const asset of unique) {
      if (!Number.isInteger(asset) || asset < 0 || asset >= records.byteLength / 128)
        throw new Error("Asset activation escaped its Product");
      const begin = records.getUint32(asset * 128 + 96, true),
        count = records.getUint32(asset * 128 + 100, true);
      for (let index = begin; index < begin + count; index++)
        pages.add(this.#descriptor.bootstrapPageIds[index]!);
    }
    for (const asset of unique) this.#assetRefs.set(asset, (this.#assetRefs.get(asset) ?? 0) + 1);
    for (const page of pages) this.#activationRefs.set(page, (this.#activationRefs.get(page) ?? 0) + 1);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      if (this.#destroyed) return;
      for (const asset of unique) {
        const count = this.#assetRefs.get(asset)! - 1;
        if (count) this.#assetRefs.set(asset, count);
        else this.#assetRefs.delete(asset);
      }
      for (const page of pages) {
        const count = this.#activationRefs.get(page)! - 1;
        if (count) this.#activationRefs.set(page, count);
        else this.#activationRefs.delete(page);
      }
    };
    const combined = AbortSignal.any([...(this.#signal ? [this.#signal] : []), ...(signal ? [signal] : [])]);
    const pending = this.#activationTail.then(async () => {
      combined.throwIfAborted();
      if (this.#destroyed) throw new Error("Geometry Product is destroyed");
      await this.#fillActivationCut([...pages], combined);
    });
    this.#activationTail = pending.catch(() => {});
    try {
      await pending;
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }
  #canRetire(page: number): boolean {
    if (this.#activationRefs.has(page)) return false;
    if (this.#inactivePage(page)) return true;
    return this.#readiness.canRetire(page, this.#requestedRetirements);
  }
  #inactivePage(page: number): boolean {
    if (this.#metadataOnly) {
      let active = false;
      for (let at = this.#pageAssetOffsets[page]!; at < this.#pageAssetOffsets[page + 1]!; at++) {
        if (this.#assetRefs.has(this.#pageAssetIndices[at]!)) {
          active = true;
          break;
        }
      }
      if (!active) return true;
    }
    return false;
  }

  bank(index: number): GPUBuffer {
    if (this.#destroyed || !Number.isInteger(index) || index < 0 || index >= 4)
      throw new RangeError("geometry bank index is invalid");
    return this.#bytePool!.banks[index]!;
  }
  get descriptor(): GeometryProductDescriptorV1 {
    return this.#descriptor;
  }
  /** CPU Product source view for external schedulers; residency keeps release ownership. */
  sourceForStreaming(): GeometryProductRevisionSourceV1 {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    return Object.freeze({
      descriptor: this.#descriptor,
      ...(this.#source.sceneAssetIndices === undefined
        ? {}
        : { sceneAssetIndices: this.#source.sceneAssetIndices }),
      readPage: (
        pageId: number,
        signal?: AbortSignal,
        priority?: 0 | 1 | 2,
        purpose?: GeometryPageReadPurpose
      ) => this.#source.readPage(pageId, signal, priority, purpose),
      ...(this.#source.readPages === undefined
        ? {}
        : {
            readPages: (
              pageIds: ArrayLike<number>,
              signal?: AbortSignal,
              priority?: 0 | 1 | 2,
              purpose?: GeometryPageReadPurpose
            ) => this.#source.readPages!(pageIds, signal, priority, purpose)
          }),
      ...(this.#source.pageLocality === undefined
        ? {}
        : { pageLocality: (pageId: number) => this.#source.pageLocality!(pageId) }),
      release: () => undefined
    });
  }
  get productGeneration(): number {
    return this.#productGeneration;
  }
  get productTableSlot(): number {
    return this.#productTableSlot;
  }
  get residencyProfile(): GeometryProductResidencyProfilePlanV1 {
    return this.#residencyProfile;
  }
  attachPageLocationSink(sink: GeometryProductPageLocationSinkV1): void {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    this.#pageLocationSink = sink;
    const pageCount = this.#descriptor.pageRecords.byteLength / GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE;
    for (let pageId = 0; pageId < pageCount; pageId++)
      sink.publishPageLocation(
        this.#productTableSlot,
        this.#productGeneration,
        pageId,
        this.#pageLocations.get(pageId)
      );
  }
  activatePublication(): void {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    if (!this.#activePublication && this.#contentRevision >= 0xfffffffe) {
      throw new RangeError("Geometry content revision exhausted");
    }
    this.#writeProductRecord(GEOMETRY_PRODUCT_TABLE_FLAG_ACTIVE_V1);
    const wasActive = this.#activePublication;
    this.#activePublication = true;
    if (!wasActive) {
      this.#contentRevision++;
      this.publicationChanged.emit("active");
    }
  }
  /** Withdraws the Product record while retaining source and resident pages for a dormant shard. */
  deactivatePublication(): void {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    if (this.#activePublication && this.#contentRevision >= 0xfffffffe) {
      throw new RangeError("Geometry content revision exhausted");
    }
    this.#writeProductRecord(0);
    const wasActive = this.#activePublication;
    this.#activePublication = false;
    if (wasActive) {
      this.#contentRevision++;
      this.publicationChanged.emit("inactive");
    }
  }
  get publicationActive(): boolean {
    return !this.#destroyed && this.#activePublication;
  }
  bindings(): GeometryProductGpuBindingsV1 {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    if (this.#pageLocationSink !== undefined) {
      return this.#pageLocationSink.bindings();
    }
    this.#bytePool!.exposeBindings();
    const owner = this;
    return Object.freeze({
      get bindingEpoch() {
        return String(owner.#bytePool!.bindingEpoch);
      },
      productTableSlot: this.#productTableSlot,
      residentClusters: this.#bytePool!.residentClusters.buffer,
      traversalAsset: (geometrySlot: number) =>
        geometrySlot < this.#descriptor.assetRecords.length / 128
          ? {
              descriptor: this.#descriptor,
              asset: geometrySlot,
              hierarchyRelocation: 0,
              bounds: this.#readiness.traversal
            }
          : undefined,
      certifiedRenderBounds:(geometrySlot:number)=>owner.certifiedRenderBounds(geometrySlot),
      productGeneration: this.#productGeneration,
      pageCount: this.#descriptor.pageRecords.byteLength / GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE,
      metadata: this.#metadata!,
      metadataByteLength: this.#metadataLayout.byteLength,
      productTableByteOffset: this.#metadataLayout.productRecord,
      pageLocationByteOffset: this.#metadataLayout.pageLocations,
      productTable: this.#metadata!,
      get banks() {
        return owner.#bytePool!.banks;
      }
    });
  }
  pageLocationTable(): GPUBuffer {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    return this.bindings().metadata;
  }
  pageLocation(pageId: number): GeometryPageLocationV1 | undefined {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    this.#assertPageId(pageId);
    return this.#pageLocations.get(pageId);
  }
  pagePinned(pageId: number): boolean {
    return this.#activationRefs.has(pageId);
  }
  // Product-local immutable physical topology, shared by all its instances.
  // No work or allocation for assets never demanded by solid optical paths.
  readonly #solidTopology = new Map<number, Promise<GeometrySolidTopology | null>>();
  readSolidTopology(assetReference: number): Promise<GeometrySolidTopology | null> {
    const local = assetReference - this.assetReferenceBegin;
    if (!this.publicationActive || local < 0) return Promise.resolve(null);
    let result = this.#solidTopology.get(local);
    if (result === undefined) {
      result = readGeometrySolidTopology(this.#descriptor, local,
        page => this.#source.readPage(page, undefined, 1, "query")).catch(() => {
          this.#solidTopology.delete(local);
          return null;
        });
      this.#solidTopology.set(local, result);
    }
    return result;
  }

  queryPageReady(pageId: number): boolean {
    return this.#pageInfluence.get(pageId)?.queryBytes !== undefined;
  }
  pageRetirementPending(pageId: number): boolean {
    return this.#requestedRetirements.has(pageId);
  }
  /** All-or-nothing acquisition from the committed view or the exact command's
   * frame-readable candidate. Abort revokes candidate leases before slot reuse. */
  queryPagesAvailable(pageIds: readonly number[], command?: GPUCommandContext): boolean {
    if (
      this.#destroyed ||
      command?.closed ||
      (this.#candidateState !== undefined && this.#candidateState.command !== command)
    ) {
      return false;
    }
    return pageIds.every(
      (pageId) =>
        this.queryPageReady(pageId) &&
        !this.#requestedRetirements.has(pageId) &&
        (this.#pageLocations.has(pageId) ||
          (command !== undefined &&
            this.#candidateState?.pageIds.includes(pageId) === true &&
            this.#stagedPages.has(pageId)))
    );
  }

  retainQueryPages(pageIds: readonly number[], command?: GPUCommandContext): GeometryQueryPageLease {
    const candidate = this.#candidateState;
    if (this.#destroyed || (candidate !== undefined && candidate.command !== command) || command?.closed) {
      throw new Error("Query pages require a committed publication or its exact open command");
    }
    if (pageIds.length > this.#residencyProfile.maxPageLeases) {
      throw new RangeError("Query page snapshot exceeds the admitted page capacity");
    }
    const candidatePages = candidate === undefined ? undefined : new Set(candidate.pageIds);
    const unique = new Set<number>();
    const pages = pageIds.map((pageId) => {
      this.#assertPageId(pageId);
      if (unique.has(pageId)) {
        throw new Error("Query page lease contains a duplicate page");
      }
      unique.add(pageId);
      const location = candidatePages?.has(pageId)
        ? this.#stagedPages.get(pageId)?.location
        : this.#pageLocations.get(pageId);
      if (location === undefined || !this.queryPageReady(pageId) || this.#requestedRetirements.has(pageId)) {
        throw new Error(`Query page ${pageId} is not available for a new snapshot`);
      }
      return Object.freeze({ pageId, location });
    });
    const bankLease = this.#bytePool!.retainBanks(command);
    const pool = GeometryProductBytePool.retain(this.device, this.#residencyProfile);
    for (const { pageId } of pages) {
      const record = this.#queryPages.get(pageId);
      if (record === undefined) {
        this.#queryPages.set(pageId, { references: 1, allocation: this.#pageLeases.get(pageId)! });
      } else {
        record.references++;
      }
    }
    let released = false;
    let poisoned = false;
    const heldPages = new Set(pages.map((page) => page.pageId));
    const dropPage = (pageId: number): void => {
      if (!heldPages.delete(pageId)) { return; }
      const record = this.#queryPages.get(pageId)!;
      record.references--;
      if (record.references === 0) {
        this.#queryPages.delete(pageId);
        if (this.#destroyed) { pool.release(record.allocation); }
        else if (this.#completedRetirements.has(pageId)) { this.#completeRetirePage(pageId); }
      }
    };
    const release = (): void => {
      if (released || (poisoned && !this.#queryTeardown)) {
        return;
      }
      released = true;
      this.#queryLeaseReleases.delete(release);
      for (const pageId of heldPages) { dropPage(pageId); }
      bankLease.release();
      pool.releaseOwner();
    };
    this.#queryLeaseReleases.add(release);
    command?.observeSubmission({
      submitted: (fence) => {
        void fence.catch((error: unknown) => {
          poisoned = true;
          this.#retirementError = String(error);
        });
      },
      aborted: release,
      failed: (error) => {
        poisoned = true;
        this.#retirementError = String(error);
      }
    });
    return Object.freeze({
      get valid() {
        return !released && !poisoned;
      },
      productTableSlot: this.#productTableSlot,
      productGeneration: this.#productGeneration,
      bindingEpoch: bankLease.bindingEpoch,
      banks: bankLease.banks,
      pages: Object.freeze(pages),
      get retainedPageCount() { return heldPages.size; },
      releaseUnusedPages: (retainedPageIds: ReadonlySet<number>) => {
        if (released || poisoned) { throw new Error("Query page release requires a live completed lease"); }
        for (const pageId of heldPages) {
          if (!retainedPageIds.has(pageId)) { dropPage(pageId); }
        }
      },
      release,
      releaseAfter: async (completion: PromiseLike<void>): Promise<void> => {
        try {
          await completion;
        } catch (error) {
          poisoned = true;
          this.#retirementError = String(error);
          throw error;
        }
        release();
      }
    });
  }

  /** Snapshot the exact minimum cut, including offscreen pages. This does not
   * initiate IO or privately submit; missing coverage prevents publication.
   * The caller schedules pages through the existing geometry streaming owner. */
  queryCoveragePages(): readonly number[] {
    const index = geometryQueryIndex(this.#descriptor);
    const pages = new Set<number>();
    for (let group = 0; group < index.groupCount; group++) {
      const at = index.groups + group * 64,
        begin = index.view.getUint32(at + 8, true),
        count = index.view.getUint32(at + 12, true);
      for (let cluster = begin; cluster < begin + count; cluster++) {
        if (index.view.getUint32(index.clusters + cluster * 8, true) === 0xffffffff)
          pages.add(index.view.getUint32(at, true));
      }
    }
    return Object.freeze([...pages]);
  }

  retainQueryGeometry(
    command?: GPUCommandContext,
    segmentBytes = this.device.limits.maxStorageBufferBindingSize,
    cut: GeometryQueryCut = geometryQueryCut(this.#descriptor)
  ): GeometryQueryGeometryLease {
    if (!Number.isSafeInteger(segmentBytes) || segmentBytes < 160) {
      throw new RangeError("Query directory segment budget must hold a complete cluster");
    }
    const descriptor = this.#descriptor;
    if (cut.descriptor !== descriptor) {
      throw new Error("Query cut belongs to a different admitted Product");
    }
    const pages = this.retainQueryPages(cut.pages, command);
    const buffers: GPUBuffer[] = [];
    let releaseBudget: (() => void) | undefined;
    let segments: readonly GeometryQueryGeometrySegment[];
    let bytes = 0;
    let primitiveCount = 0;
    try {
      const directory = geometryQueryDirectorySegments(
        descriptor,
        pages.pages,
        this.#productGeneration,
        Math.min(
          segmentBytes,
          this.device.limits.maxBufferSize,
          this.device.limits.maxStorageBufferBindingSize
        ),
        cut,
        this.#pageInfluence
      );
      for (const segment of directory) {
        bytes += segment.bytes.byteLength;
        primitiveCount += segment.primitiveCount;
      }
      releaseBudget = reserveGeometryProductMetadataBytes(this.device, bytes);
      segments = Object.freeze(
        directory.map((segment, index) => {
          const metadata = this.device.createBuffer({
            label: `Geometry immutable query directory segment ${index}`,
            size: segment.bytes.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
            mappedAtCreation: true
          });
          buffers.push(metadata);
          new Uint8Array(metadata.getMappedRange()).set(segment.bytes);
          metadata.unmap();
          return Object.freeze({
            metadata,
            queryTrianglePrefixWordOffset: segment.prefixWordOffset,
            queryAssets: segment.assets
          });
        })
      );
    } catch (error) {
      for (const buffer of buffers) {
        buffer.destroy();
      }
      releaseBudget?.();
      pages.release();
      throw error;
    }
    const releaseReservation = releaseBudget;
    let released = false;
    let poisoned = false;
    const release = (): void => {
      if (released || (poisoned && !this.#queryTeardown)) {
        return;
      }
      released = true;
      this.#queryLeaseReleases.delete(release);
      for (const buffer of buffers) {
        buffer.destroy();
      }
      releaseReservation();
      pages.release();
    };
    this.#queryLeaseReleases.add(release);
    command?.observeSubmission({
      submitted: (fence) => {
        void fence.catch(() => {
          poisoned = true;
        });
      },
      aborted: release,
      failed: () => {
        poisoned = true;
      }
    });
    return Object.freeze({
      cut,
      get valid() {
        return !released && pages.valid;
      },
      productTableSlot: pages.productTableSlot,
      productGeneration: pages.productGeneration,
      bindingEpoch: pages.bindingEpoch,
      banks: pages.banks,
      pages: pages.pages,
      segments,
      assetReferenceBegin:
        this.#pageLocationSink?.assetReferenceBegin(this.#productTableSlot, this.#productGeneration) ?? 0,
      metadataByteLength: bytes,
      queryPrimitiveCount: primitiveCount,
      get retainedPageCount() { return pages.retainedPageCount; },
      releaseUnusedPages: (retainedPageIds: ReadonlySet<number>) => pages.releaseUnusedPages!(retainedPageIds),
      release,
      releaseAfter: async (completion: PromiseLike<void>): Promise<void> => {
        // Failed completion must retain both metadata and geometry. The page
        // lease also records the failure for validity and retirement evidence.
        try {
          await completion;
        } catch (error) {
          poisoned = true;
          await pages.releaseAfter(Promise.reject(error));
          throw error;
        }
        release();
      }
    });
  }
  /** Drops all GPU allocations after device loss while retaining the Product source. */
  abandonForDeviceLoss(): void {
    this.#queryTeardown = true;
    if (this.#destroyed) {
      for (const release of this.#queryLeaseReleases) {
        release();
      }
      return;
    }
    this.#candidateState?.command.abort(new Error("Geometry device epoch abandoned"));
    this.#activePublication = false;
    this.publicationChanged.emit("destroyed");
    this.publicationChanged.clear();
    for (const release of this.#queryLeaseReleases) {
      release();
    }
    this.#destroyGpuResources();
    this.#destroyed = true;
  }
  /** Transfer source ownership to the replacement device, then drop lost GPU data. */
  checkpointForDeviceLoss(): GeometryProductRevisionSourceV1 {
    // device.lost listeners may already have abandoned GPU allocations. That
    // does not release the CPU revision source needed for recovery.
    if ((this.#destroyed && !this.#queryTeardown) || this.#recoverySourceTransferred) {
      throw new Error("Product residency has already retired or transferred its recovery source");
    }
    this.abandonForDeviceLoss();
    this.#recoverySourceTransferred = true;
    return this.#source;
  }
  /** Records a consumer use for age-aware eviction; it never changes GPU state. */
  advanceStreamingTime(nowMs: number): void {
    if (!Number.isFinite(nowMs) || nowMs < 0) {
      throw new RangeError("Geometry residency time must be finite and nonnegative");
    }
    this.#policyOriginMs ??= nowMs;
    this.#policyTick = Math.max(this.#policyTick, Math.floor((nowMs - this.#policyOriginMs) * 0.06));
  }

  touchPage(pageId: number, frameIndex: number): boolean {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    this.#assertPageId(pageId);
    if (!Number.isSafeInteger(frameIndex) || frameIndex < 0)
      throw new RangeError("Geometry Product frame index must be non-negative");
    const location = this.#pageLocations.get(pageId);
    if (!location) return false;
    this.#frameClock = Math.max(this.#frameClock, frameIndex);
    this.#pageLastUsed.set(pageId, Math.max(this.#pageLastUsed.get(pageId) ?? 0, frameIndex));
    const history = this.#pageHistory.get(pageId);
    if (history && frameIndex > history.lastUsedFrame) {
      history.lastUsed = this.#policyTick;
      history.lastUsedFrame = frameIndex;
      history.visibleFrequency = Math.min(255, history.visibleFrequency + 1);
    }
    return true;
  }
  /** Delayed GPU request/visibility feedback; cost is a source-provided normalized estimate. */
  recordDemand(
    pageId: number,
    frameIndex: number,
    visible: boolean,
    predictive: boolean,
    refetchCost = 1
  ): void {
    this.#assertPageId(pageId);
    if (
      !Number.isSafeInteger(frameIndex) ||
      frameIndex < 0 ||
      !Number.isFinite(refetchCost) ||
      refetchCost < 1
    )
      throw new RangeError("Geometry Product demand feedback is invalid");
    this.#frameClock = Math.max(this.#frameClock, frameIndex);
    const history = this.#history(pageId);
    const elapsed = Math.max(0, this.#policyTick - history.lastFeedbackFrame);
    const decay = 2 ** (-elapsed / 32);
    history.demandFrequency = Math.min(255, history.demandFrequency * decay + 1);
    history.visibleFrequency = Math.min(255, history.visibleFrequency * decay + (visible ? 1 : 0));
    history.lastFeedbackFrame = this.#policyTick;
    history.refetchCost = refetchCost;
    if (predictive)
      history.predictedUntil = Math.max(history.predictedUntil, this.#policyTick + EVICTION_HYSTERESIS_FRAMES);
    if (
      !history.rerequestNoted &&
      history.lastEvicted >= 0 &&
      this.#policyTick - history.lastEvicted <= EVICTION_THRASH_WINDOW_FRAMES
    ) {
      this.#shortTermRerequests++;
      history.rerequestNoted = true;
    }
    if (this.#pageLocations.has(pageId)) this.touchPage(pageId, frameIndex);
  }

  /** Usage and misses carry the same projected-error bid, but usage never
   * creates scheduler IO. Two time spans retain max bids across alternating
   * consumers; no permanent lifetime maximum is used for replacement. */
  recordStreamingBid(pageId: number, packed: number): void {
    const history = this.#history(pageId);
    const category = (packed & GEOMETRY_PAGE_DEMAND_FLAG_CURRENT_VIEW_MISSING) !== 0 ? 3 :
      (packed & GEOMETRY_PAGE_DEMAND_FLAG_SHADOW) !== 0 ? 2 :
      (packed & GEOMETRY_PAGE_DEMAND_FLAG_PREDICTIVE) !== 0 ? 0 : 1;
    const value = category * 65536 + Math.max(1, packed & 0xffff);
    const span = Math.floor(this.#policyTick / RESIDENCY_BID_SPAN_TICKS);
    if (span !== history.bidSpan) {
      history.previousBid = span === history.bidSpan + 1 ? history.currentBid : 0;
      history.currentBid = 0;
      history.bidSpan = span;
    }
    history.currentBid = Math.max(history.currentBid, value);
  }

  replacementCandidates(frameIndex: number, protectedPages?: ReadonlyMap<number, unknown>): GeometryResidencyReplacementCandidate[] {
    const candidates: GeometryResidencyReplacementCandidate[] = [];
    for (const pageId of this.#pageLocations.keys()) {
      if (this.#activationRefs.has(pageId) || this.#requestedRetirements.has(pageId) ||
          this.#queryPages.has(pageId) || protectedPages?.has(pageId) || !this.#canRetire(pageId)) {
        continue;
      }
      const history = this.#history(pageId);
      if (this.#policyTick - history.residentSince < 2 || this.#policyTick < history.predictedUntil ||
          (history.reloads > 0 && this.#policyTick - history.residentSince < EVICTION_HYSTERESIS_FRAMES)) {
        continue;
      }
      const stale = frameIndex - (this.#pageLastUsed.get(pageId) ?? 0) >= 2 &&
        this.#policyTick - history.lastUsed >= 2;
      const span = Math.floor(this.#policyTick / RESIDENCY_BID_SPAN_TICKS);
      const value = span === history.bidSpan ? Math.max(history.currentBid, history.previousBid) :
        span === history.bidSpan + 1 ? history.currentBid : 0;
      // A recently used page with no numeric receipt is conservatively main.
      const category = stale ? 0 : value === 0 ? 3 : Math.floor(value / 65536);
      const lease = this.#pageLeases.get(pageId)!;
      candidates.push({ residency: this, lease, pageId, productGeneration: this.#productGeneration,
        bytes: lease.allocatedBytes, category, priority: stale ? 0 : Math.max(1, value % 65536),
        keepScore: this.#evictionKeepScore(pageId, this.#policyTick) });
    }
    return candidates;
  }

  get pendingRetirementLeases(): readonly GeometryPageLease[] {
    const leases: GeometryPageLease[] = [];
    for (const page of this.#requestedRetirements) leases.push(this.#pageLeases.get(page)!);
    for (const page of this.#retiringLocations.keys()) leases.push(this.#pageLeases.get(page)!);
    return leases;
  }

  allocationRequest(page: GeometryPageProductV1): GeometryPageAllocationRequest {
    const prepared = this.#prepareResidentPage(page);
    if (!prepared.draw) throw new Error("Geometry replacement requires prepared descriptors");
    return {
      bytes: prepared.draw.repackedBytes.byteLength,
      descriptors: prepared.draw.rasterRows.length / HOT_RASTER_CLUSTER_WORDS
    };
  }

  canAllocateAfterRetiring(request: GeometryPageAllocationRequest, leases: readonly GeometryPageLease[]): boolean {
    return this.#bytePool!.canAllocateAfterRetiring(request, leases);
  }
  /**
   * Selects non-pinned pages using age and a minimum residency cooldown. The
   * caller must call beginRetirePage() and wait for its submission boundary.
   */
  selectEvictionCandidates(
    frameIndex: number,
    maxBytes: number,
    minimumAge = 2,
    maxPages = Infinity,
    protectedPages?: ReadonlyMap<number, unknown>
  ): readonly number[] {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    if (
      !Number.isSafeInteger(frameIndex) ||
      frameIndex < 0 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0 ||
      !Number.isSafeInteger(minimumAge) ||
      minimumAge < 0
    ) {
      throw new RangeError("Geometry Product eviction budget/age is invalid");
    }
    this.#frameClock = Math.max(this.#frameClock, frameIndex);
    const candidates = [...this.#pageLocations.entries()]
      .filter(
        ([pageId, location]) =>
          !this.#activationRefs.has(pageId) &&
          !this.#requestedRetirements.has(pageId) &&
          !this.#queryPages.has(pageId) &&
          !protectedPages?.has(pageId) &&
          this.#canRetire(pageId)
      )
      .filter(([pageId]) => {
        const history = this.#history(pageId);
        return (
          this.#policyTick - history.residentSince >= minimumAge &&
          this.#policyTick - history.lastUsed >= minimumAge &&
          frameIndex - (this.#pageLastUsed.get(pageId) ?? 0) >= minimumAge &&
          this.#policyTick >= history.predictedUntil &&
          (history.reloads === 0 || this.#policyTick - history.residentSince >= EVICTION_HYSTERESIS_FRAMES)
        );
      })
      .sort(
        (a, b) =>
          this.#evictionKeepScore(a[0], this.#policyTick) - this.#evictionKeepScore(b[0], this.#policyTick) || a[0] - b[0]
      );
    const selected: number[] = [];
    let bytes = 0;
    for (const [pageId] of candidates) {
      if (selected.length >= maxPages || bytes >= maxBytes) {
        break;
      }
      const pageBytes = this.#pageLeases.get(pageId)!.allocatedBytes;
      if (bytes + pageBytes > maxBytes && !Number.isFinite(maxPages)) continue;
      selected.push(pageId);
      bytes += pageBytes;
    }
    return Object.freeze(selected);
  }
  get allocationFrozen(): boolean {
    return this.#bytePool?.frozen ?? false;
  }
  /** The byte pool is growing; a failed Stage waits for it instead of evicting. */
  get allocationGrowing(): boolean {
    return this.#bytePool?.growthPending ?? false;
  }
  residentPagePhysicalBytes(pageId: number): number {
    this.#assertPageId(pageId);
    return this.#pageLeases.get(pageId)?.allocatedBytes ?? 0;
  }
  groupReadinessDirectory(): Uint8Array<ArrayBuffer> {
    return residentGroupDirectory(this.#descriptor, this.#readiness.directory());
  }
  renderDependencyPages(pageId: number): readonly number[] {
    return this.#readiness.ancestorPages(pageId);
  }
  replacementDependencyPages(pageId: number): readonly number[] {
    return this.#readiness.ancestorPages(pageId, true);
  }
  refinementPages(pageId: number, depth: number, limit: number): readonly number[] {
    return this.#readiness.descendantPages(pageId, depth, limit);
  }
  groupAddress(groupId: number): (GeometryPageLocationV1 & { readonly byteOffset: number }) | undefined {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    return this.#groupLocations.get(groupId);
  }
  /** Scheduler staging sink. The page was hash-verified before this synchronous
   * payload write into a hidden slot; no address becomes visible here. */
  uploadCost(page: GeometryPageProductV1): number {
    if (this.#pageLocations.has(page.pageId) || this.#stagedPages.has(page.pageId)) return 0;
    return this.#prepareResidentPage(page).uploadBytes;
  }
  async preparePageForUpload(page: GeometryPageProductV1): Promise<void> {
    const prepared = this.#prepareResidentPage(page);
    if (
      prepared.draw ||
      this.#stagedPages.has(page.pageId) ||
      (this.#pageLocations.has(page.pageId) &&
        !this.#requestedRetirements.has(page.pageId) &&
        !this.#retiringLocations.has(page.pageId))
    ) {
      return;
    }
    const draw = await prepareResidentDrawPage(this.#descriptor, page.pageId, page.bytes, page.queryBytes);
    if (this.#destroyed || page.revision !== this.#descriptor.revision) {
      throw new Error("Resident draw preparation completed for an obsolete owner");
    }
    this.#preparedPages.set(page, Object.freeze({ ...prepared, draw }));
  }
  /** Capacity pressure leaves a verified completion queued; it never stages
   * only a partial page. */
  tryStagePage(page: GeometryPageProductV1): boolean {
    if (this.#destroyed) {
      throw new Error("VirtualGeometryResidency is destroyed");
    }
    this.#assertPageId(page.pageId);
    if (
      page.revision !== this.#descriptor.revision ||
      page.bytes.byteLength !== geometryPagePayloadBytes(this.#descriptor, page.pageId) ||
      !sameBytes(page.productId, this.#descriptor.productId) ||
      !sameBytes(
        page.decodedHash128,
        decodeGeometryProductPageRecordV1(this.#descriptor, page.pageId).decodedHash128
      )
    ) {
      throw new Error("Geometry Product page identity or payload is invalid");
    }
    if (this.#pageLocations.has(page.pageId) || this.#stagedPages.has(page.pageId)) {
      if (page.queryBytes !== undefined) this.#retainQueryPage(page.pageId, this.#prepareResidentPage(page));
      return true;
    }
    if (this.#retiringLocations.has(page.pageId)) {
      return false;
    }
    if (this.#contentRevision >= 0xfffffffe) {
      throw new RangeError("Geometry content revision exhausted");
    }
    if (this.#activatingPages.has(page.pageId)) return false;
    const prepared = this.#prepareResidentPage(page);
    if (!prepared.draw) {
      throw new Error("Streaming page omitted descriptor preparation");
    }
    const uploadPayloadBytes = prepared.draw.repackedBytes.byteLength;
    const lease = this.#bytePool!.allocate(uploadPayloadBytes);
    if (lease === undefined) {
      return false;
    }
    if (!this.#bytePool!.prepareClusters(lease, prepared.draw, this.#productTableSlot)) {
      this.#bytePool!.release(lease);
      return false;
    }
    let location: GeometryPageLocationV1;
    try {
      location = this.#writeResidentPage(page, lease, GEOMETRY_PAGE_LOCATION_RESIDENT);
    } catch (error) {
      this.#bytePool!.release(lease);
      throw error;
    }
    this.#stagedPages.set(page.pageId, Object.freeze({
      page, location, stagedAtMs: performance.now(), uploadBytes: this.uploadCost(page)
    }));
    this.workChanged.emit();
    return true;
  }
  stagePage(page: GeometryPageProductV1): void {
    if (!this.tryStagePage(page)) {
      throw new Error("Geometry byte allocation unavailable; completion must remain queued");
    }
  }
  /** Encodes pending mapping publications into the caller's frame encoder and
   * returns exactly the page ids whose copies were encoded. Staged pages without
   * a current directory address stay staged and are retried by a later frame. */
  preparePublication(
    command: GPUCommandContext,
    pageIds: readonly number[],
    budget?: GeometryMetadataPublicationBudget,
    uploads?: BufferUploadRegion[]
  ): readonly number[] {
    if (this.#destroyed) throw new Error("VirtualGeometryResidency is destroyed");
    if (this.#candidateState !== undefined) {
      throw new Error("Geometry residency already has a pending frame publication");
    }
    let encoded: number[] = [];
    const retiring: number[] = [];
    const regions: BufferUploadRegion[] = [];
    for (const pageId of pageIds) {
      const staged = this.#stagedPages.get(pageId);
      if (staged === undefined) continue;
      const address = this.#pageLocationAddress(pageId);
      if (address === undefined) continue;
      encoded.push(pageId);
    }
    // A request is only admitted while no other live page depends on it, but a
    // later publication may have activated a child under that still-mapped
    // parent. Re-validate the complete request set against the current cut and
    // cancel stale requests (the page stays resident; eviction may ask again).
    let stale = true;
    while (stale) {
      stale = false;
      for (const pageId of this.#requestedRetirements) {
        if (this.#inactivePage(pageId)) continue;
        if (this.#activationRefs.has(pageId) || !this.#readiness.canRetire(pageId, this.#requestedRetirements)) {
          this.#requestedRetirements.delete(pageId);
          stale = true;
        }
      }
    }
    for (const pageId of this.#requestedRetirements) {
      const address = this.#pageLocationAddress(pageId);
      if (address === undefined) continue;
      retiring.push(pageId);
    }
    let readiness = this.#readiness.plan(encoded, retiring, (page) => this.#inactivePage(page));
    if (budget && encoded.length > 0 &&
        ((encoded.length + retiring.length) * GEOMETRY_PAGE_LOCATION_STRIDE + readiness.changed.size * 4 > budget.maxBytes ||
         encoded.length + retiring.length + readiness.changed.size > budget.maxRegions)) {
      const candidates = encoded;
      // Mapping additional pages can only add effective groups: every parent
      // is required, and retired pages remain physically absent. Find the
      // largest fitting prefix instead of discarding half the usable budget.
      let lower = budget.allowOversize && retiring.length === 0 ? 1 : 0;
      let upper = candidates.length - 1;
      readiness.rollback();
      while (lower < upper) {
        const count = Math.ceil((lower + upper) / 2);
        const trial = this.#readiness.plan(candidates.slice(0, count), retiring, (page) => this.#inactivePage(page));
        const fits =
          (count + retiring.length) * GEOMETRY_PAGE_LOCATION_STRIDE + trial.changed.size * 4 <= budget.maxBytes &&
          count + retiring.length + trial.changed.size <= budget.maxRegions;
        trial.rollback();
        if (fits) {
          lower = count;
        } else {
          upper = count - 1;
        }
      }
      encoded = candidates.slice(0, lower);
      readiness = this.#readiness.plan(encoded, retiring, (page) => this.#inactivePage(page));
    }
    let payloadBytes = 0;
    for (const pageId of encoded) {
      const staged = this.#stagedPages.get(pageId)!;
      const address = this.#pageLocationAddress(pageId)!;
      payloadBytes += staged.page.bytes.byteLength;
      regions.push({ destination: address.buffer, destinationOffset: address.byteOffset,
        bytes: encodeGeometryProductGpuLocationV1(staged.location) });
    }
    for (const pageId of retiring) {
      const address = this.#pageLocationAddress(pageId)!;
      const bytes = new Uint8Array(GEOMETRY_PAGE_LOCATION_STRIDE);
      new Uint32Array(bytes.buffer).set([
        GEOMETRY_PAGE_LOCATION_NON_RESIDENT,
        GEOMETRY_PAGE_LOCATION_NON_RESIDENT,
        0,
        0
      ]);
      regions.push({ destination: address.buffer, destinationOffset: address.byteOffset, bytes });
    }
    const directory = new DataView(
      this.#descriptor.groupDirectory.buffer,
      this.#descriptor.groupDirectory.byteOffset,
      this.#descriptor.groupDirectory.byteLength
    );
    for (const [group, ready] of readiness.changed) {
      const address =
        this.#pageLocationSink?.groupFlagsAddress(this.#productTableSlot, this.#productGeneration, group) ??
        (this.#metadata
          ? { buffer: this.#metadata, byteOffset: this.#metadataLayout.groupDirectory + group * 96 + 12 }
          : undefined);
      if (!address) throw new Error("Geometry effective group has no publication address");
      const flags = directory.getUint32(group * 16 + 12, true) | (ready ? GEOMETRY_GROUP_EFFECTIVE : 0);
      regions.push({
        destination: address.buffer,
        destinationOffset: address.byteOffset,
        bytes: new Uint8Array(new Uint32Array([flags]).buffer)
      });
    }
    if (regions.length === 0) {
      readiness.rollback();
      return Object.freeze([]);
    }
    if (this.#contentRevision >= 0xfffffffe) {
      throw new RangeError("Geometry content revision exhausted");
    }
    const nextRevision = this.#contentRevision + 1;
    const candidateAssetRevisions = new Uint32Array(this.#assetContentRevisions);
    const influences = new Map<number, GeometryResidencyInfluenceV1>();
    for (const pageId of [...encoded, ...retiring]) {
      for (
        let index = this.#pageAssetOffsets[pageId]!;
        index < this.#pageAssetOffsets[pageId + 1]!;
        index++
      ) {
        candidateAssetRevisions[this.#pageAssetIndices[index]!] = nextRevision;
      }
      const prepared = this.#pageInfluence.get(pageId);
      if (prepared === undefined) {
        throw new Error("Geometry publication is missing validated page bounds");
      }
      const influence = this.#computePageInfluence(prepared);
      for (const asset of influence.fallbackAssets) {
        mergeGeometryInfluence(influences, {
          assetIndex: asset,
          min: [0, 0, 0],
          max: [0, 0, 0],
          revision: nextRevision,
          fullAsset: true
        });
      }
      for (const [asset, bounds] of influence.bounds) {
        mergeGeometryInfluence(influences, {
          assetIndex: asset,
          min: [bounds[0]!, bounds[1]!, bounds[2]!],
          max: [bounds[3]!, bounds[4]!, bounds[5]!],
          revision: nextRevision
        });
      }
    }
    const candidate: GeometryPublication = {
      command,
      pageIds: encoded,
      retiringPageIds: retiring,
      nextRevision,
      candidateAssetRevisions,
      influences: [...influences.values()],
      cost: {
        payloadBytes,
        metadataBytes: regions.reduce((bytes, region) => bytes + region.bytes.byteLength, 0),
        metadataRegions: regions.length,
        effectiveGroups: [...readiness.changed.values()].filter(Boolean).length,
        retiredPages: retiring.length
      }
    };
    this.#candidateState = candidate;
    command.observeSubmission({
      aborted: () => {
        readiness.rollback();
        if (this.#candidateState === candidate) {
          this.#candidateState = undefined;
          this.contentChanged.emit();
        }
      },
      failed: (error) => {
        this.#retirementError = String(error);
      },
      submitted: (fence) => {
        readiness.commit();
        this.#commitPublication(candidate);
        if (retiring.length > 0) {
          void fence.then(
            () => {
              if (this.#destroyed) return;
              for (const pageId of retiring) this.#completeRetirePage(pageId);
            },
            (error: unknown) => {
              // A rejected fence never authorizes reuse, even before device.lost.
              this.#retirementError = String(error);
              for (const page of retiring) this.#retirementWaiters.get(page)?.reject(error);
            }
          );
        }
      }
    });
    this.contentChanged.emit();
    // Hooks already own rollback if encoding throws after some copies.
    readiness.activate();
    if (uploads) {
      for (const region of regions) {
        uploads.push(region);
      }
    } else {
      command.uploadRegions(regions);
    }
    return Object.freeze(encoded);
  }
  get candidatePublicationCost(): GeometryMetadataPublicationCost | undefined {
    return this.#candidateState?.cost;
  }
  /** Only the exact command that encoded the candidate may commit it. */
  #commitPublication(candidate: GeometryPublication): void {
    if (this.#destroyed) return;
    if (this.#candidateState !== candidate) {
      throw new Error("Geometry submission does not own its candidate");
    }
    this.#contentRevision = candidate.nextRevision;
    this.#assetContentRevisions.set(candidate.candidateAssetRevisions);
    this.#candidateState = undefined;
    this.contentChanged.emit();
    for (const influence of candidate.influences) {
      mergeGeometryInfluence(this.#pendingInfluences, influence);
      if (influence.fullAsset) this.#influenceFallbacks++;
      else this.#influenceAssets++;
    }
    for (const pageId of candidate.pageIds) {
      const staged = this.#stagedPages.get(pageId);
      if (staged === undefined) continue;
      this.#stagedPages.delete(pageId);
      this.#pageLocations.set(pageId, staged.location);
      this.#preparedPages.delete(staged.page);
      this.#pageLastUsed.set(pageId, 0);
      this.#onResident(pageId);
      this.#publishGroupsForPage(pageId, staged.location);
    }
    for (const pageId of candidate.retiringPageIds) {
      const location = this.#pageLocations.get(pageId)!;
      this.#requestedRetirements.delete(pageId);
      this.#pageLocations.delete(pageId);
      this.#retiringLocations.set(pageId, location);
      let resolve!: () => void, reject!: (error: unknown) => void;
      const promise = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      void promise.catch(() => {});
      this.#retirementWaiters.set(pageId, { promise, resolve, reject });
      this.#releaseQueryPage(pageId);
      if ((this.#pageLastUsed.get(pageId) ?? 0) === 0) {
        this.#retiredNeverUsed++;
      }
      this.#pageLastUsed.delete(pageId);
      const page = decodeGeometryProductPageRecordV1(this.#descriptor, pageId);
      for (let group = page.firstGroup; group < page.firstGroup + page.groupCount; group++)
        this.#groupLocations.delete(group);
    }
  }
  get candidateRetiringPageIds(): readonly number[] {
    return this.#candidateState?.retiringPageIds ?? [];
  }
  /** Drops staged pages without publishing them: cancel, generation replacement,
   * retirement or device loss. Their slots return to the shared pool. */
  releaseStagedPages(pageIds: readonly number[]): void {
    if (pageIds.some((pageId) => this.#candidateState?.pageIds.includes(pageId))) {
      // Withdrawal may race an encoded but unsubmitted frame. Cancel that
      // entire frame before its hidden slots become available for reuse.
      this.#candidateState!.command.abort(new Error("Encoded geometry publication withdrawn"));
    }
    for (const pageId of pageIds) {
      if (this.#stagedPages.delete(pageId)) {
        this.#releaseQueryPage(pageId);
        this.#releaseStagedSlot(pageId);
      }
    }
  }
  get stagedPageIds(): readonly number[] {
    return Object.freeze([...this.#stagedPages.keys()]);
  }
  get stagedUploadBytes(): number {
    let bytes = 0;
    for (const staged of this.#stagedPages.values()) {
      bytes += staged.uploadBytes;
    }
    return bytes;
  }
  stagedAtMs(pageId: number): number | undefined {
    return this.#stagedPages.get(pageId)?.stagedAtMs;
  }
  #releaseStagedSlot(pageId: number): void {
    const lease = this.#pageLeases.get(pageId);
    if (lease === undefined) {
      return;
    }
    this.#bytePool!.release(lease);
    this.#pageLeases.delete(pageId);
    this.#pagePayloadBytes.delete(pageId);
  }
  #pageLocationAddress(
    pageId: number
  ): { readonly buffer: GPUBuffer; readonly byteOffset: number } | undefined {
    const sinkAddress = this.#pageLocationSink?.pageLocationAddress(
      this.#productTableSlot,
      this.#productGeneration,
      pageId
    );
    if (sinkAddress !== undefined) return sinkAddress;
    if (this.#pageLocationSink !== undefined || this.#metadata === undefined) return undefined;
    return Object.freeze({
      buffer: this.#metadata,
      byteOffset: this.#metadataLayout.pageLocations + pageId * GEOMETRY_PAGE_LOCATION_STRIDE
    });
  }
  beginRetirePage(pageId: number): void {
    this.#assertPageId(pageId);
    if (this.#stagedPages.has(pageId)) {
      this.releaseStagedPages([pageId]);
      return;
    }
    const location = this.#pageLocations.get(pageId);
    if (!location || this.#activationRefs.has(pageId)) return;
    // Request only. Mapping revocation and the matching VSM damage belong to
    // one ordinary frame; an aborted frame retains the previous cut unchanged.
    if (!this.#canRetire(pageId)) return;
    this.#requestedRetirements.add(pageId);
    this.workChanged.emit();
  }
  #completeRetirePage(pageId: number): void {
    this.#assertPageId(pageId);
    if (!this.#retiringLocations.has(pageId)) return;
    this.#completedRetirements.add(pageId);
    if (this.#queryPages.has(pageId)) {
      return;
    }
    this.#completedRetirements.delete(pageId);
    this.#retiringLocations.delete(pageId);
    this.#bytePool!.release(this.#pageLeases.get(pageId)!);
    this.#pageLeases.delete(pageId);
    this.#pagePayloadBytes.delete(pageId);
    const history = this.#history(pageId);
    this.#lifetimeFrames += Math.max(0, this.#frameClock - history.residentSinceFrame);
    this.#lifetimeTicks += Math.max(0, this.#policyTick - history.residentSince);
    history.lastEvicted = this.#policyTick;
    history.rerequestNoted = false;
    this.#evictedPages++;
    this.#retirementWaiters.get(pageId)?.resolve();
    this.#retirementWaiters.delete(pageId);
  }
  writePageLocation(
    location: GeometryPageLocationV1,
    target = new ArrayBuffer(GEOMETRY_PAGE_LOCATION_STRIDE)
  ): ArrayBuffer {
    new Uint8Array(target).set(encodeGeometryProductGpuLocationV1(location));
    return target;
  }
  evidence(): VirtualGeometryResidencyEvidenceV1 {
    const pinnedPages = [...this.#activationRefs.keys()].filter((page) =>
      this.#pageLocations.has(page)
    ).length;
    const global = geometryProductGpuBudgetEvidence(this.device);
    const residentBytes = this.#pagePhysicalBytes(this.#pageLocations);
    const residentPayloadBytes = this.#payloadBytes(this.#pageLocations);
    return Object.freeze({
      queryCpuBytes: this.#queryCpuBytes,
      queryRootBytes: this.#queryRootBytes,
      groupReadinessBytes: geometryGroupReadinessBytes(this.#descriptor),
      querySnapshots: this.#queryLeaseReleases.size,
      queryPages: this.#queryPages.size,
      queryRetainedBytes: [...this.#queryPages.values()].reduce(
        (bytes, record) => bytes + record.allocation.allocatedBytes,
        0
      ),
      residencyProfile: this.#residencyProfile.profile,
      profileBankBytes: this.#residencyProfile.bankBytes,
      profileCapacityBytes: this.#residencyProfile.capacityBytes,
      productGeneration: this.#productGeneration,
      offeredRevisions: 1,
      admittedRevisions: this.#failedPages ? 0 : 1,
      activeRevisions: this.#activePublication ? 1 : 0,
      failedRevisions: this.#failedPages ? 1 : 0,
      requestedPages: this.#activationRefs.size,
      residentPages: this.#pageLocations.size,
      stagedPages: this.#stagedPages.size,
      stagedBytes: this.#stagedPageBytes(),
      pinnedPages,
      retiringPages: this.#retiringLocations.size,
      retirementError: this.#retirementError,
      residentBytes,
      retiringBytes: this.#pagePhysicalBytes(this.#retiringLocations),
      residentPayloadBytes,
      retiringPayloadBytes: this.#payloadBytes(this.#retiringLocations),
      residentInternalSlackBytes: residentBytes - residentPayloadBytes,
      influenceAssets: this.#influenceAssets,
      influenceFallbacks: this.#influenceFallbacks,
      refineInfluenceGroups: this.#refineInfluence.indexedGroups,
      refineInfluenceOverflowed: this.#refineInfluence.overflowed,
      totalPages: this.#descriptor.pageRecords.byteLength / GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE,
      evictedPages: this.#evictedPages,
      retiredNeverUsedPages: this.#retiredNeverUsed,
      residentNeverUsedPages: [...this.#pageLastUsed.values()].reduce((count, frame) => count + Number(frame === 0), 0),
      uploadedBytes: this.#uploadedBytes,
      metadataBytes: this.#metadata === undefined ? 0 : this.#metadataLayout.byteLength,
      bankCount: 4,
      leaseCapacity: this.#residencyProfile.maxPageLeases,
      allocatorCpuBytes: this.#bytePool?.evidence().allocatorCpuBytes ?? 0,
      allocationFailure: this.#bytePool?.evidence().lastFailure ?? "none",
      residentClusters: this.#bytePool?.residentClusters.evidence(),
      allocatedCapacityBytes:
        (this.#metadata === undefined ? 0 : this.#metadataLayout.byteLength) +
        (this.#bytePool?.allocatedBankBytes ?? 0),
      sharedBankCapacityBytes: this.#bytePool?.allocatedBankBytes ?? 0,
      globalAllocatedCapacityBytes: global.allocatedBytes,
      globalMetadataBytes: global.metadataBytes,
      globalTotalCapacityBytes: global.totalBytes,
      globalPeakCapacityBytes: global.peakBytes,
      globalCapacityLimitBytes: global.limitBytes,
      globalMetadataLimitBytes: global.metadataLimitBytes,
      averagePageLifetimeFrames: this.#evictedPages === 0 ? 0 : this.#lifetimeFrames / this.#evictedPages,
      averagePageLifetimeMs: this.#evictedPages === 0 ? 0 : this.#lifetimeTicks * (1000 / 60) / this.#evictedPages,
      reloads: this.#reloads,
      shortTermRerequests: this.#shortTermRerequests,
      thrashBytes: this.#thrashBytes,
      invalidGeneration: 0,
      failedPages: this.#failedPages
    });
  }
  #pagePhysicalBytes(pages: ReadonlyMap<number, GeometryPageLocationV1>): number {
    let bytes = 0;
    for (const pageId of pages.keys()) bytes += this.#pageLeases.get(pageId)!.allocatedBytes;
    return bytes;
  }
  #payloadBytes(pages: ReadonlyMap<number, GeometryPageLocationV1>): number {
    let bytes = 0;
    for (const pageId of pages.keys()) {
      bytes += this.#pagePayloadBytes.get(pageId)!;
    }
    return bytes;
  }
  #stagedPageBytes(): number {
    let bytes = 0;
    for (const pageId of this.#stagedPages.keys()) bytes += this.#pagePayloadBytes.get(pageId) ?? 0;
    return bytes;
  }
  #prepareResidentPage(page: GeometryPageProductV1): ProductResidentPage {
    let value = this.#preparedPages.get(page);
    if (!value) {
      value =
        preparedResidentPage(page) ??
        prepareProductResidentAttributes(this.#descriptor, page.pageId, page.bytes, page.queryBytes);
      if (value.rawPayloadBytes !== geometryPagePayloadBytes(this.#descriptor, page.pageId)) {
        throw new Error("Geometry prepared payload differs from its authenticated directory");
      }
      if (value.controlContentHash !== geometryQueryContentHash(this.#descriptor)) {
        throw new Error("Geometry prepared page belongs to different query metadata");
      }
      this.#preparedPages.set(page, value);
      // Edge registration is monotonic: only ever-resident coarse parents can
      // have contributed cached shadow content, and those were validated here.
      this.#refineInfluence.registerPage(page.pageId, value.refineEdges, value.groupBounds, value.groupBegin);
    }
    return value;
  }
  #reserveQueryCpu(bytes: number): void {
    let ledger = queryCpuLedgers.get(this.device);
    if (!ledger) {
      ledger = { bytes: 0 };
      queryCpuLedgers.set(this.device, ledger);
    }
    if (bytes > this.#queryCpuLimit - ledger.bytes) {
      throw new RangeError("Geometry query CPU working set exceeds its configured shared admission capacity");
    }
    ledger.bytes += bytes;
    this.#queryCpuBytes += bytes;
  }
  #queryPageBytes(value: ProductResidentPage): number {
    return (
      (value.queryBytes?.byteLength ?? 0) +
      (value.queryGeometry?.byteLength ?? 0) +
      value.groupBounds.byteLength +
      value.refineEdges.byteLength
    );
  }
  #retainQueryPage(pageId: number, value: ProductResidentPage): void {
    const previous = this.#pageInfluence.get(pageId);
    if (previous && (previous.queryBytes !== undefined || value.queryBytes === undefined)) return;
    this.#reserveQueryCpu(this.#queryPageBytes(value) - (previous ? this.#queryPageBytes(previous) : 0));
    this.#pageInfluence.set(pageId, value);
  }
  #releaseQueryPage(pageId: number): void {
    const value = this.#pageInfluence.get(pageId);
    if (!value) return;
    const bytes = this.#queryPageBytes(value);
    queryCpuLedgers.get(this.device)!.bytes -= bytes;
    this.#queryCpuBytes -= bytes;
    this.#pageInfluence.delete(pageId);
  }
  /** Conservative object-space influence of one prepared page, per asset. An
   * asset falls back to whole-instance damage when any of its groups cannot be
   * proven, and the fallback is counted. */
  #computePageInfluence(prepared: ProductResidentPage): {
    readonly bounds: Map<number, Float32Array>;
    readonly fallbackAssets: Set<number>;
  } {
    const bounds = new Map<number, Float32Array>();
    const fallbackAssets = new Set<number>();
    const scratch = new Float32Array(GEOMETRY_REFINE_INFLUENCE_FLOATS);
    for (let local = 0; local < prepared.groupCount; local++) {
      const groupId = prepared.groupBegin + local;
      const directory = this.#residencyDirectory;
      const proven = this.#refineInfluence.influence(
        groupId,
        prepared.groupBounds,
        prepared.groupBegin,
        scratch
      );
      for (
        let owner = directory.groupAssetOffsets[groupId]!;
        owner < directory.groupAssetOffsets[groupId + 1]!;
        owner++
      ) {
        const asset = directory.groupAssets[owner];
        if (asset === undefined || asset === 0xffffffff || fallbackAssets.has(asset)) {
          continue;
        }
        if (!proven) {
          fallbackAssets.add(asset);
          bounds.delete(asset);
          continue;
        }
        const existing = bounds.get(asset);
        if (existing === undefined) {
          bounds.set(asset, Float32Array.from(scratch));
          continue;
        }
        for (let axis = 0; axis < 3; axis++) {
          existing[axis] = Math.min(existing[axis]!, scratch[axis]!);
          existing[axis + 3] = Math.max(existing[axis + 3]!, scratch[axis + 3]!);
        }
      }
    }
    return { bounds, fallbackAssets };
  }

  publicationPayloadBytes(pageId: number): number {
    return geometryPagePayloadBytes(this.#descriptor, pageId);
  }

  publicationHint(pageId: number): GeometryPagePublicationHintV1 {
    const prepared = this.#pageInfluence.get(pageId);
    if (prepared === undefined) {
      throw new Error("Geometry publication hint requires a prepared page");
    }
    const influence = this.#computePageInfluence(prepared);
    const regions: GeometryPagePublicationHintV1["regions"][number][] = [];
    for (const assetIndex of influence.fallbackAssets) {
      regions.push({ assetIndex, min: [0, 0, 0], max: [0, 0, 0], fullAsset: true });
    }
    for (const [assetIndex, bounds] of influence.bounds) {
      regions.push({ assetIndex, min: bounds.subarray(0, 3), max: bounds.subarray(3, 6) });
    }
    const record = decodeGeometryProductPageRecordV1(this.#descriptor, pageId);
    return {
      regions,
      triangleCount: prepared.triangleCount,
      payloadBytes: geometryPagePayloadBytes(this.#descriptor, pageId),
      metadataBytes: GEOMETRY_PAGE_LOCATION_STRIDE + record.groupCount * 4,
      metadataRegions: 1 + record.groupCount,
      // A scheduling estimate only. GPU projection remains the authoritative union.
      damageUnits: influence.fallbackAssets.size > 0 ? 64 : Math.max(1, regions.length * 4)
    };
  }
  /** Snapshot, not drain: an aborted VSM command must not consume damage.
   * Bounded by asset count while shadows are disabled across many publications. */
  residencyInfluences(): readonly GeometryResidencyInfluenceV1[] {
    const merged = new Map(this.#pendingInfluences);
    for (const change of this.#candidateState?.influences ?? []) {
      mergeGeometryInfluence(merged, change);
    }
    return [...merged.values()];
  }
  /** Called only by the command that submitted the corresponding VSM damage. */
  acknowledgeResidencyInfluences(changes: readonly GeometryResidencyInfluenceV1[]): void {
    for (const change of changes) {
      if (this.#pendingInfluences.get(change.assetIndex)?.revision === change.revision) {
        this.#pendingInfluences.delete(change.assetIndex);
      }
    }
  }
  get refineInfluenceOverflowed(): boolean {
    return this.#refineInfluence.overflowed;
  }
  get refineInfluenceGroups(): number {
    return this.#refineInfluence.indexedGroups;
  }
  certifiedRenderBounds(asset:number):readonly number[]|undefined {
    return this.#certifiedRenderBounds.get(asset)??undefined;
  }
  private registerResidentRenderBounds(prepared:ProductResidentPage):void{
    const d=this.#residencyDirectory, a=new DataView(this.#descriptor.assetRecords.buffer,this.#descriptor.assetRecords.byteOffset,this.#descriptor.assetRecords.byteLength);
    const failed=prepared.draw?.uncertifiedAssetRenderBounds;
    for(let g=prepared.groupBegin;g<prepared.groupBegin+prepared.groupCount;g++){
      const first=d.groupAssetOffsets[g]!,end=d.groupAssetOffsets[g+1]!;
      for(let i=first;i<end;i++){
        const asset=d.groupAssets[i]!;
        // Page vertex proof used its exact control-index owner. Multi-owner ambiguity must fall back.
        if(!Array.isArray(failed)||failed.includes(asset)||end-first!==1){this.#certifiedRenderBounds.set(asset,null);continue;}
        if(this.#certifiedRenderBounds.has(asset))continue;
        const b=Array.from({length:6},(_,j)=>a.getFloat32(asset*128+48+j*4,true));
        this.#certifiedRenderBounds.set(asset,b.every(Number.isFinite)&&b.slice(0,3).every((x,j)=>x<=b[j+3]!)?Object.freeze(b):null);
      }
    }
  }
  /** Upload only the validated prefix into an unpublished, exact-length lease. */
  #writeResidentPage(
    page: GeometryPageProductV1,
    lease: GeometryPageLease,
    flags: number
  ): GeometryPageLocationV1 {
    const prepared = this.#prepareResidentPage(page);
    if (!prepared.draw) {
      throw new Error("Resident page descriptors were not prepared before upload admission");
    }
    this.registerResidentRenderBounds(prepared);
    const repackedBytes = prepared.draw.repackedBytes;
    const uploadPayloadBytes = repackedBytes.byteLength;
    if (
      prepared.rawPayloadBytes !== geometryPagePayloadBytes(this.#descriptor, page.pageId) ||
      uploadPayloadBytes > lease.allocatedBytes
    ) {
      throw new Error(
        `Geometry prepared payload disagrees with its directory allocation (page=${page.pageId}, raw=${prepared.rawPayloadBytes}, dir=${geometryPagePayloadBytes(this.#descriptor, page.pageId)}, repacked=${uploadPayloadBytes}, lease=${lease.allocatedBytes})`
      );
    }
    if (this.#bytePool!.frozen) {
      throw new Error("Geometry upload cannot write through an unsubmitted bank growth");
    }
    const clusters = this.#bytePool!.prepareClusters(lease, prepared.draw, this.#productTableSlot);
    if (!clusters) {
      throw new RangeError("Resident descriptor/topology pressure requires page retirement");
    }
    // Reserve the CPU side before writing/owning the GPU allocation. Failure
    // leaves neither an unaccounted Query page nor a partially owned lease.
    this.#retainQueryPage(page.pageId, prepared);
    try {
      this.device.queue.writeBuffer(
        this.#bytePool!.banks[lease.bankIndex]!,
        lease.byteOffset,
        new Uint8Array(repackedBytes)
      );
    } catch (error) {
      this.#releaseQueryPage(page.pageId);
      throw error;
    }
    this.#pageLeases.set(page.pageId, lease);
    this.#pagePayloadBytes.set(page.pageId, uploadPayloadBytes);
    this.#uploadedBytes += uploadPayloadBytes;
    return Object.freeze({
      bankIndex: lease.bankIndex,
      byteOffset: lease.byteOffset,
      payloadBytes: uploadPayloadBytes,
      productGeneration: this.#productGeneration,
      flags,
      descriptorFirst: clusters.first,
      descriptorCount: clusters.count,
      descriptorGeneration: clusters.generation,
      repackedGroupOffsets: prepared.draw.repackedGroupOffsets,
      repackedGroupBytes: prepared.draw.repackedGroupBytes
    });
  }
  #history(pageId: number): PageEvictionHistory {
    let history = this.#pageHistory.get(pageId);
    if (!history) {
      history = {
        residentSince: this.#policyTick,
        residentSinceFrame: this.#frameClock,
        lastUsed: this.#policyTick,
        lastUsedFrame: this.#frameClock,
        demandFrequency: 0,
        visibleFrequency: 0,
        lastFeedbackFrame: this.#policyTick,
        predictedUntil: 0,
        refetchCost: 1,
        lastEvicted: -1,
        rerequestNoted: false,
        reloads: 0,
        bidSpan: Math.floor(this.#policyTick / RESIDENCY_BID_SPAN_TICKS),
        currentBid: 0,
        previousBid: 0
      };
      this.#pageHistory.set(pageId, history);
    }
    return history;
  }
  #onResident(pageId: number): void {
    const history = this.#history(pageId);
    if (history.lastEvicted >= 0) {
      history.reloads++;
      this.#reloads++;
      if (this.#policyTick - history.lastEvicted <= EVICTION_THRASH_WINDOW_FRAMES)
        this.#thrashBytes += this.#pagePayloadBytes.get(pageId) ?? 0;
    }
    history.residentSince = this.#policyTick;
    history.residentSinceFrame = this.#frameClock;
    history.lastUsed = this.#policyTick;
    history.lastUsedFrame = this.#frameClock;
    history.lastEvicted = -1;
    history.rerequestNoted = false;
  }
  #evictionKeepScore(pageId: number, frameIndex: number): number {
    const history = this.#history(pageId);
    const decay = 2 ** (-Math.max(0, frameIndex - history.lastFeedbackFrame) / 32);
    return (
      Math.max(0, 64 - (frameIndex - history.lastUsed)) +
      history.demandFrequency * decay * 8 +
      history.visibleFrequency * decay * 12 +
      (this.#residencyDirectory.pageImportance[pageId] ?? 0) * 16 +
      history.refetchCost * 4
    );
  }
  #publishGroupsForPage(pageId: number, location: GeometryPageLocationV1): void {
    const groupView = new DataView(
      this.#descriptor.groupDirectory.buffer,
      this.#descriptor.groupDirectory.byteOffset,
      this.#descriptor.groupDirectory.byteLength
    );
    const page = decodeGeometryProductPageRecordV1(this.#descriptor, pageId);
    for (let groupId = page.firstGroup; groupId < page.firstGroup + page.groupCount; groupId++)
      if (groupView.getUint32(groupId * 16, true) === pageId)
        this.#groupLocations.set(
          groupId,
          Object.freeze({
            ...location,
            byteOffset: location.byteOffset + groupView.getUint32(groupId * 16 + 4, true)
          })
        );
  }
  #writeProductRecord(flags: number): void {
    const descriptor = this.#descriptor;
    const record = packGeometryProductTableRecordV1({
      productGeneration: this.#productGeneration,
      flags,
      assetBegin: 0,
      assetCount: descriptor.assetRecords.byteLength / 128,
      rootBegin: 0,
      rootCount: geometryRootDirectory(descriptor).ids.length,
      hierarchyBegin: 0,
      hierarchyCount: descriptor.hierarchyNodes.byteLength / 48,
      groupBegin: 0,
      groupCount: descriptor.groupDirectory.byteLength / 16,
      pageBegin: 0,
      pageCount: descriptor.pageRecords.byteLength / 32,
      vertexFormatBegin: 0,
      vertexFormatCount: descriptor.vertexFormats.byteLength / 16
    });
    if (this.#metadata !== undefined) {
      this.device.queue.writeBuffer(this.#metadata, this.#metadataLayout.productRecord, record);
    }
  }
  destroy(): void {
    if (this.#destroyed) return;
    this.#candidateState?.command.abort(new Error("Geometry residency destroyed"));
    // A growth-only command can own query leases even without a page-table
    // candidate. Settle its abort before walking the allocation ownership map.
    this.#bytePool?.abortPendingFrame(new Error("Geometry residency destroyed"));
    this.#destroyed = true;
    this.#activePublication = false;
    this.publicationChanged.emit("destroyed");
    this.publicationChanged.clear();
    this.#destroyGpuResources();
    this.#source.release();
  }
  #destroyGpuResources(): void {
    this.#bytePool?.abortPendingFrame(
      new Error("Geometry residency ownership ended during capacity encoding")
    );
    this.#removePoolListener?.();
    for (const [pageId, lease] of this.#pageLeases) {
      if (!this.#queryPages.has(pageId)) {
        this.#bytePool!.release(lease);
      }
    }
    this.#bytePool?.releaseOwner();
    this.#bytePool = undefined;
    this.#metadata?.destroy();
    for (const release of this.#releaseReservations.splice(0)) release();
    this.#pageLocations.clear();
    this.#stagedPages.clear();
    this.#candidateState = undefined;
    this.#pageInfluence.clear();
    if (this.#queryCpuBytes) {
      queryCpuLedgers.get(this.device)!.bytes -= this.#queryCpuBytes;
      this.#queryCpuBytes = 0;
      this.#queryRootBytes = 0;
    }
    this.#pendingInfluences.clear();
    this.#activationRefs.clear();
    this.#activatingPages.clear();
    this.#assetRefs.clear();
    this.#refineInfluence.clear();
    this.#retiringLocations.clear();
    this.#requestedRetirements.clear();
    this.#completedRetirements.clear();
    for (const waiter of this.#retirementWaiters.values())
      waiter.reject(new Error("Geometry device epoch retired"));
    this.#retirementWaiters.clear();
    this.#groupLocations.clear();
    this.#pageLeases.clear();
    this.#pagePayloadBytes.clear();
    this.#pageLastUsed.clear();
    this.#pageHistory.clear();
  }
  #assertPageId(pageId: number): void {
    const pageCount = this.#descriptor.pageRecords.byteLength / 32;
    if (!Number.isSafeInteger(pageId) || pageId < 0 || pageId >= pageCount)
      throw new RangeError("Geometry Product pageId is outside the descriptor");
  }
}

/**
 * The current Product raster/shading specialization declares the metadata
 * heap, four fixed page banks, and the existing frame/material buffers in one
 * compute stage.  This is a capability of the concrete consumer ABI, not a
 * new global sparse-shading baseline; callers must request it before device
 * creation when they admit a Product scene.
 */
// Product traversal plus the current single-bin material/shadow publication
// consumes fifteen storage-buffer bindings in its highest consumer variant;
// request the next aligned device limit so pipeline layout validation cannot
// succeed at admission and fail later during shader creation.
export const VIRTUAL_GEOMETRY_PRODUCT_REQUIRED_STORAGE_BUFFERS_PER_SHADER_STAGE = 16;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}
function createStorageBuffer(device: GPUDevice, label: string, byteLength: number): GPUBuffer {
  const size = Math.max(4, Math.ceil(byteLength / 4) * 4);
  if (!Number.isSafeInteger(size)) throw new RangeError("Geometry Product metadata buffer size is invalid");
  return device.createBuffer({ label, size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
}
function u32LittleEndian(values: Uint32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(values.byteLength),
    view = new DataView(bytes.buffer);
  for (let i = 0; i < values.length; i++) view.setUint32(i * 4, values[i]!, true);
  return bytes;
}
function align16(value: number): number {
  const result = Math.ceil(value / 16) * 16;
  if (!Number.isSafeInteger(result)) throw new RangeError("Geometry Product metadata heap size overflow");
  return result;
}
function metadataLayout(descriptor: GeometryProductDescriptorV1, productTableSlot: number): MetadataLayout {
  let cursor = GEOMETRY_PRODUCT_METADATA_HEAP_HEADER_BYTES_V1;
  const take = (bytes: number): number => {
    cursor = align16(cursor);
    const offset = cursor;
    cursor += bytes;
    if (!Number.isSafeInteger(cursor)) throw new RangeError("Geometry Product metadata heap size overflow");
    return offset;
  };
  const productCapacity = productTableSlot + 1;
  if (!Number.isSafeInteger(productCapacity))
    throw new RangeError("Geometry Product table capacity overflow");
  const productTable = take(productCapacity * 64),
    productRecord = productTable + productTableSlot * 64,
    assetReferences = take(descriptor.assetRecords.byteLength / 8),
    assetRecords = take(descriptor.assetRecords.byteLength),
    rootNodeIds = take(geometryRootDirectory(descriptor).ids.byteLength),
    hierarchyNodes = take(descriptor.hierarchyNodes.byteLength),
    groupDirectory = take(descriptor.groupDirectory.byteLength * 6),
    pageLocations = take(descriptor.pageRecords.byteLength),
    vertexFormats = take(descriptor.vertexFormats.byteLength);
  return Object.freeze({
    byteLength: align16(cursor),
    productTable,
    productRecord,
    productCapacity,
    assetReferences,
    assetRecords,
    rootNodeIds,
    hierarchyNodes,
    groupDirectory,
    pageLocations,
    vertexFormats
  });
}
/** Union across pages and across publications not yet consumed by VSM.
 * One unproven contribution dominates all proven subsets for the same asset. */
function mergeGeometryInfluence(
  target: Map<number, GeometryResidencyInfluenceV1>,
  change: GeometryResidencyInfluenceV1
): void {
  const previous = target.get(change.assetIndex);
  const fullAsset = previous?.fullAsset === true || change.fullAsset === true;
  target.set(
    change.assetIndex,
    Object.freeze({
      assetIndex: change.assetIndex,
      revision: Math.max(previous?.revision ?? 0, change.revision),
      fullAsset,
      min: Object.freeze([
        Math.min(previous?.min[0] ?? change.min[0], change.min[0]),
        Math.min(previous?.min[1] ?? change.min[1], change.min[1]),
        Math.min(previous?.min[2] ?? change.min[2], change.min[2])
      ] as const),
      max: Object.freeze([
        Math.max(previous?.max[0] ?? change.max[0], change.max[0]),
        Math.max(previous?.max[1] ?? change.max[1], change.max[1]),
        Math.max(previous?.max[2] ?? change.max[2], change.max[2])
      ] as const)
    })
  );
}

function buildMetadataHeap(
  descriptor: GeometryProductDescriptorV1,
  layout: MetadataLayout,
  productGeneration: number,
  productTableSlot: number,
  assetCount: number,
  bankByteCapacity: number
): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(layout.byteLength);
  const header = packGeometryProductMetadataHeapHeaderV1({
    bankByteCapacity,
    productCount: layout.productCapacity,
    productCapacity: layout.productCapacity,
    totalWords: layout.byteLength / 4,
    productTableWordOffset: layout.productTable / 4,
    assetReferenceWordOffset: layout.assetReferences / 4,
    assetRecordWordOffset: layout.assetRecords / 4,
    rootNodeIdWordOffset: layout.rootNodeIds / 4,
    hierarchyWordOffset: layout.hierarchyNodes / 4,
    groupDirectoryWordOffset: layout.groupDirectory / 4,
    pageLocationWordOffset: layout.pageLocations / 4,
    vertexFormatWordOffset: layout.vertexFormats / 4
  });
  bytes.set(header, 0);
  bytes.set(
    packGeometryProductTableRecordV1({
      productGeneration,
      flags: 0,
      assetBegin: 0,
      assetCount,
      rootBegin: 0,
      rootCount: geometryRootDirectory(descriptor).ids.length,
      hierarchyBegin: 0,
      hierarchyCount: descriptor.hierarchyNodes.byteLength / 48,
      groupBegin: 0,
      groupCount: descriptor.groupDirectory.byteLength / 16,
      pageBegin: 0,
      pageCount: descriptor.pageRecords.byteLength / 32,
      vertexFormatBegin: 0,
      vertexFormatCount: descriptor.vertexFormats.byteLength / 16
    }),
    layout.productRecord
  );
  for (let asset = 0; asset < assetCount; asset++)
    bytes.set(
      packGeometryProductAssetReferenceV1({
        productTableSlot,
        productGeneration,
        assetRecordIndex: asset,
        flags: 0
      }),
      layout.assetReferences + asset * 16
    );
  bytes.set(geometryRootDirectory(descriptor).assets, layout.assetRecords);
  bytes.set(u32LittleEndian(geometryRootDirectory(descriptor).ids), layout.rootNodeIds);
  bytes.set(descriptor.hierarchyNodes, layout.hierarchyNodes);
  bytes.set(residentGroupDirectory(descriptor), layout.groupDirectory);
  const locationView = new DataView(bytes.buffer);
  for (let page = 0; page < descriptor.pageRecords.byteLength / 32; page++) {
    const at = layout.pageLocations + page * GEOMETRY_PAGE_LOCATION_STRIDE;
    locationView.setUint32(at, GEOMETRY_PAGE_LOCATION_NON_RESIDENT, true);
    locationView.setUint32(at + 4, GEOMETRY_PAGE_LOCATION_NON_RESIDENT, true);
  }
  bytes.set(descriptor.vertexFormats, layout.vertexFormats);
  return bytes;
}

function initialPageBankBytes(
  descriptor: GeometryProductDescriptorV1,
  pages: readonly number[],
  bankCount = 4
): number {
  let bytes = 0;
  let largest = 16;
  for (const page of pages) {
    const payload = Math.ceil(geometryPageRepackedBoundBytes(descriptor, page) / 16) * 16;
    bytes += payload;
    largest = Math.max(largest, payload);
  }
  return Math.max(largest, Math.ceil((bytes * 1.25) / (16 * Math.max(1, bankCount))) * 16);
}
