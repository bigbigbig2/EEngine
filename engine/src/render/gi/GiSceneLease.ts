import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import { geometryQueryIndex, geometryQueryClusterGroup } from "../../assets/geometry-product/GeometryQueryProduct.js";
import { geometryQueryCut, geometryQueryPartialExactCut, geometryQueryMissingGroupPages, type GeometryQueryCut, type GeometryQueryAssetDemand } from "../../gpu/GeometryQueryCut.js";
import { GeometryQueryInstanceSnapshot } from "../../gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryTransforms } from "../../gpu/GeometryQueryTransforms.js";
import { GeometryQueryWorkingSet } from "../../gpu/GeometryQueryWorkingSet.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import type { GpuScene, InstanceSetHandle } from "../../gpu/GpuScene.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GeometryQueryGeometryLease, VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES
} from "../../gpu/GeometryQueryDirectory.js";
import { GiSceneQuery, type GiSceneQueryDomain } from "./GiSceneQuery.js";
import { GI_SCENE_ASSET_BYTES, GI_SCENE_NODE_BYTES, type GiMissingSubtreeRequest } from "./GiSceneIndex.js";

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
  /** A resource lease is not a full physical coverage certificate. All admitted
   * roots are exact leaves; absent roots remain explicit per-ray Unknown. */
  readonly support: GiSceneGeometrySupport;
}

export interface GiSceneLeaseCostBreakdown {
  readonly queryBudgetBytes: number;
  readonly topReserveBytes: number;
  readonly availableCutBudgetBytes: number;
  readonly includeInlineCache: boolean;
  readonly vgPageDirect?: boolean;
  readonly boundedHotTriangleCacheBytes?: number;
  readonly boundedHotTriangleCacheCapBytes?: number;
  readonly bytesPerPrimitiveTotal: number;
  readonly bytesPerClusterTotal: number;
  readonly residentPrimitiveCount: number;
  readonly residentClusterCount: number;
  readonly residentPageCount: number;
  readonly residentDecodedTriangleBytes: number;
  readonly residentInlineAttrMetaBytes: number;
  readonly residentDuplicatedCore8MetaBytes: number;
  readonly residentDirectoryPrimitiveBytes: number;
  readonly residentClusterBvhAndDirectoryBytes: number;
  readonly residentAssetAndMissingRecordBytes: number;
  readonly residentCutTotalBytes: number;
  readonly reclaimableByVgPageDirectAndMetaDedupBytes: number;
  readonly fullRequiredPrimitiveCount: number;
  readonly fullRequiredClusterCount: number;
  readonly fullRequiredCutBytes: number;
  readonly budgetShortfallBytes: number;
  readonly portableFlatTriBufferMaxPrimitives: number;
  readonly deviceMaxStorageBufferBindingSize: number;
  readonly deviceFlatTriBufferMaxPrimitives: number;
}

export interface GiSceneGeometrySupport {
  readonly exactAssetCount: number;
  readonly omittedAssetCount: number;
  readonly unrepresentedAssetCount:number;
  readonly unmatchedInstanceCount: number;
  readonly missingSubtreeCount:number;
  readonly scope: "global-exact-assets" | "partial-exact-assets";
  readonly selectionDomain: GiSceneQueryDomain;
  readonly costBreakdown?: GiSceneLeaseCostBreakdown;
}

interface Pending {
  readonly tier: "coarse" | "fine";
  readonly reason: "refresh" | "upgrade";
  readonly window: GiLeaseWindow;
  readonly queryBytes: number;
  readonly fineErrorIndex: number;
  readonly source: GeometryQueryInstanceSnapshot;
  readonly products: readonly VirtualGeometryResidency[];
  readonly productEpochs?: readonly {slot:number;generation:number;assetReferenceBegin:number}[];
  sets: readonly { product: VirtualGeometryResidency; set: GeometryQueryWorkingSet }[];
  readonly cuts: (GeometryQueryCut | undefined)[];
  readonly fullCuts?: readonly GeometryQueryCut[];
  readonly selectedErrors: number[];
  readonly requiredAssetMasks?: readonly (readonly boolean[])[];
  readonly unmatchedInstanceCount?:number;
  readonly requested: boolean[];
  building: boolean;
  abandoned: boolean;
  budgetBlocked?:boolean;
}

export const GI_LEASE_MAX_BYTES_PERFORMANCE = 64 * 1024 * 1024;
export const GI_LEASE_MAX_BYTES_QUALITY = 128 * 1024 * 1024;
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

const WEBGPU_PORTABLE_MAX_STORAGE_BUFFER_BINDING_BYTES = 128 * 1024 * 1024;
const GI_DECODED_TRIANGLE_VERTEX_BYTES_PER_PRIMITIVE = 36;
const GI_INLINE_ATTR_META_BYTES_PER_PRIMITIVE = 16;
const GI_LEGACY_INLINE_CACHE_BYTES_PER_PRIMITIVE =
  GI_DECODED_TRIANGLE_VERTEX_BYTES_PER_PRIMITIVE + GI_INLINE_ATTR_META_BYTES_PER_PRIMITIVE;
const GI_LEGACY_CORE8_META_BYTES_PER_PRIMITIVE = 16;
const GI_LEGACY_INLINE_CWBVH8_CLUSTER_NODE_BYTES = 160;

/**
 * W4-PREREQ-1 VG-page-direct byte footprint:
 * - `0 B/tri` flat decoded triangle buffer (`resident_bank_0..N` V5 pages read directly).
 * - `4 B/tri` primitive remap word in `directories` + `4 B/tri` mirrored inside `Core8` merged arena = `8 B/tri` total.
 * - Per-cluster extra above `estimateCutIndexBytes` (`180 B/cluster`):
 *   - Partial cut (`missingGroups > 0`, micro-leaf subdivision off): `32 B` `GiClusterDecodeHeader` + `148 B` `Core8` copy + `56 B` outer CWBVH-8 = `236 B/cluster` (`416 B/cluster` total).
 *   - Full exact cut (`missingGroups === 0`, `5`-node / `32`-leaf micro-tree active): `236 B + 912 B = 1,148 B/cluster` (`1,328 B/cluster` total).
 */
const GI_VG_DIRECT_CORE8_DIR_BYTES_PER_PRIMITIVE = 4;
const GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_PARTIAL = 236;
const GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_FULL = 1148;

function estimateLegacyFlatTriCutBudgetBytes(cut: GeometryQueryCut, includeInlineCache: boolean): number {
  const indexBytes = estimateCutIndexBytes(cut) + (cut.missingGroups?.length ?? 0) * 192;
  if (!includeInlineCache) {
    return indexBytes;
  }
  return (
    indexBytes +
    cut.primitiveCount * (GI_LEGACY_INLINE_CACHE_BYTES_PER_PRIMITIVE + GI_LEGACY_CORE8_META_BYTES_PER_PRIMITIVE) +
    cut.clusters.length * GI_LEGACY_INLINE_CWBVH8_CLUSTER_NODE_BYTES
  );
}

function estimateCutBudgetBytes(cut: GeometryQueryCut, includeInlineCache: boolean): number {
  const missingCount = cut.missingGroups?.length ?? 0;
  const indexBytes = estimateCutIndexBytes(cut) + missingCount * 192;
  if (!includeInlineCache) {
    return indexBytes;
  }
  const clusterExtra =
    missingCount === 0 ? GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_FULL : GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_PARTIAL;
  return (
    indexBytes +
    cut.primitiveCount * GI_VG_DIRECT_CORE8_DIR_BYTES_PER_PRIMITIVE +
    cut.clusters.length * clusterExtra
  );
}

/**
 * Exact byte-level data cost breakdown of a `GiSceneLease` cut against its full exact LOD-0 demand
 * and WebGPU single-binding portable buffer limits (`maxStorageBufferBindingSize`).
 */
export function quantifyGiSceneLeaseCostBreakdown(input: {
  readonly cuts: readonly GeometryQueryCut[];
  readonly fullCuts?: readonly GeometryQueryCut[];
  readonly instanceCount: number;
  readonly queryBudgetBytes: number;
  readonly includeInlineCache: boolean;
  readonly maxStorageBufferBindingSize?: number;
  readonly vgPageDirect?: boolean;
}): GiSceneLeaseCostBreakdown {
  const topReserveBytes = estimateTopReserveBytes(input.instanceCount);
  const availableCutBudgetBytes = Math.max(0, Math.floor(input.queryBudgetBytes) - topReserveBytes);
  const includeInlineCache = input.includeInlineCache;
  const vgPageDirect = input.vgPageDirect === true;
  const bytesPerPrimitiveTotal = vgPageDirect
    ? 4 + (includeInlineCache ? GI_VG_DIRECT_CORE8_DIR_BYTES_PER_PRIMITIVE : 0)
    : 4 + (includeInlineCache ? GI_LEGACY_INLINE_CACHE_BYTES_PER_PRIMITIVE + GI_LEGACY_CORE8_META_BYTES_PER_PRIMITIVE : 0);
  const bytesPerClusterTotal =
    GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES +
    4 +
    2 * GI_SCENE_NODE_BYTES +
    (includeInlineCache
      ? vgPageDirect
        ? GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_FULL
        : GI_LEGACY_INLINE_CWBVH8_CLUSTER_NODE_BYTES
      : 0);

  let residentPrimitiveCount = 0;
  let residentClusterCount = 0;
  let residentPageCount = 0;
  let residentAssetAndMissingRecordBytes = 0;
  let residentCutTotalBytes = 0;
  for (const cut of input.cuts) {
    residentPrimitiveCount += cut.primitiveCount;
    residentClusterCount += cut.clusters.length;
    residentPageCount += cut.pages.length;
    residentAssetAndMissingRecordBytes +=
      GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES +
      4 +
      cut.assets.length * GI_SCENE_ASSET_BYTES +
      (cut.missingGroups?.length ?? 0) * 192;
    residentCutTotalBytes += vgPageDirect
      ? estimateCutBudgetBytes(cut, includeInlineCache)
      : estimateLegacyFlatTriCutBudgetBytes(cut, includeInlineCache);
  }

  const residentDecodedTriangleBytes =
    includeInlineCache && !vgPageDirect
      ? residentPrimitiveCount * GI_DECODED_TRIANGLE_VERTEX_BYTES_PER_PRIMITIVE
      : 0;
  const residentInlineAttrMetaBytes =
    includeInlineCache && !vgPageDirect
      ? residentPrimitiveCount * GI_INLINE_ATTR_META_BYTES_PER_PRIMITIVE
      : 0;
  const residentDuplicatedCore8MetaBytes = includeInlineCache
    ? residentPrimitiveCount *
      (vgPageDirect ? GI_VG_DIRECT_CORE8_DIR_BYTES_PER_PRIMITIVE : GI_LEGACY_CORE8_META_BYTES_PER_PRIMITIVE)
    : 0;
  const residentDirectoryPrimitiveBytes = residentPrimitiveCount * 4;
  const residentClusterBvhAndDirectoryBytes = residentClusterCount * bytesPerClusterTotal;

  const fullSourceCuts = input.fullCuts ?? input.cuts;
  let fullRequiredPrimitiveCount = 0;
  let fullRequiredClusterCount = 0;
  let fullRequiredCutBytes = 0;
  for (const cut of fullSourceCuts) {
    fullRequiredPrimitiveCount += cut.primitiveCount;
    fullRequiredClusterCount += cut.clusters.length;
    fullRequiredCutBytes += vgPageDirect
      ? estimateCutBudgetBytes(cut, includeInlineCache)
      : estimateLegacyFlatTriCutBudgetBytes(cut, includeInlineCache);
  }

  const maxBindingBytes = input.maxStorageBufferBindingSize ?? WEBGPU_PORTABLE_MAX_STORAGE_BUFFER_BINDING_BYTES;
  const boundedHotCapBytes = 12 * 1024 * 1024;
  const boundedHotTriangleCacheBytes =
    vgPageDirect && includeInlineCache
      ? Math.min(
          residentPrimitiveCount * GI_DECODED_TRIANGLE_VERTEX_BYTES_PER_PRIMITIVE,
          boundedHotCapBytes,
          Math.floor(Math.max(0, availableCutBudgetBytes - residentCutTotalBytes) / 2)
        )
      : 0;
  return Object.freeze({
    queryBudgetBytes: Math.floor(input.queryBudgetBytes),
    topReserveBytes,
    availableCutBudgetBytes,
    includeInlineCache,
    ...(vgPageDirect
      ? {
          vgPageDirect: true,
          boundedHotTriangleCacheBytes,
          boundedHotTriangleCacheCapBytes: boundedHotCapBytes
        }
      : {}),
    bytesPerPrimitiveTotal,
    bytesPerClusterTotal,
    residentPrimitiveCount,
    residentClusterCount,
    residentPageCount,
    residentDecodedTriangleBytes,
    residentInlineAttrMetaBytes,
    residentDuplicatedCore8MetaBytes,
    residentDirectoryPrimitiveBytes,
    residentClusterBvhAndDirectoryBytes,
    residentAssetAndMissingRecordBytes,
    residentCutTotalBytes,
    reclaimableByVgPageDirectAndMetaDedupBytes: vgPageDirect
      ? 0
      : residentDecodedTriangleBytes + residentDuplicatedCore8MetaBytes,
    fullRequiredPrimitiveCount,
    fullRequiredClusterCount,
    fullRequiredCutBytes,
    budgetShortfallBytes: Math.max(0, fullRequiredCutBytes - availableCutBudgetBytes),
    portableFlatTriBufferMaxPrimitives: Math.floor(
      WEBGPU_PORTABLE_MAX_STORAGE_BUFFER_BINDING_BYTES / GI_DECODED_TRIANGLE_VERTEX_BYTES_PER_PRIMITIVE
    ),
    deviceMaxStorageBufferBindingSize: maxBindingBytes,
    deviceFlatTriBufferMaxPrimitives: Math.floor(
      maxBindingBytes / GI_DECODED_TRIANGLE_VERTEX_BYTES_PER_PRIMITIVE
    )
  });
}

/** Reserve actual representation for every required Product before spending
 * the remainder on resident triangles. Proportional primitive-only allocation
 * can starve a tiny Product of its fixed metadata and missing-root records.
 * Called only when starting a new lease, never on ordinary query frames. */
export function planExactLeaseProductBudgets(
  fullCuts:readonly GeometryQueryCut[],
  availableIndexBytes:number,
  retryIndex:number,
  includeInlineCache:boolean
):readonly number[] {
  const exact=fullCuts.map(cut=>estimateCutBudgetBytes(cut,includeInlineCache));
  const totalExact=exact.reduce((a,b)=>a+b,0);
  const available=Math.max(0,Math.floor(availableIndexBytes));
  const retry=Math.floor(available/Math.pow(2,retryIndex));
  if(totalExact<=retry)return exact;
  const minimum=fullCuts.map((cut,i)=>Math.min(exact[i]!,
    estimateCutBudgetBytes(geometryQueryPartialExactCut(cut,new Set()),includeInlineCache)));
  const totalMinimum=minimum.reduce((a,b)=>a+b,0);
  // A smaller retry must not erase physically representable required roots.
  // If the actual total budget cannot hold even that floor, retain the
  // existing bounded admission/fail-closed semantics; never invent support.
  if(totalMinimum>available){
    return exact.map(cost=>Math.floor(retry*cost/Math.max(1,totalExact)));
  }
  const budget=Math.min(totalExact,Math.max(retry,totalMinimum));
  if(budget===totalExact)return exact;
  const residual=budget-totalMinimum;
  const totalResidual=totalExact-totalMinimum;
  return minimum.map((floor,i)=>floor+Math.floor(residual*(exact[i]!-floor)/Math.max(1,totalResidual)));
}
/** Apply the real metadata/cache admission bound to complete exact assets.
 * No decimated parent cluster is ever exposed to a ray as a source hit. */
export function selectExactLeaseCut(
  descriptor: GeometryQueryCut["descriptor"],
  requested: readonly boolean[],
  preferred: readonly boolean[],
  maximumBytes: number,
  includeInlineCache: boolean,
  priorityPages:ReadonlySet<number>=new Set(),
  preferredDomains?:readonly GeometryQueryAssetDemand["domain"][]
): GeometryQueryCut {
  const demand=(mask:readonly boolean[]): GeometryQueryAssetDemand[] =>
    mask.map(active=>({active,domain:null,maximumError:0}));
  const full=geometryQueryCut(descriptor,demand(requested),"exact");
  if(estimateCutBudgetBytes(full,includeInlineCache)<=maximumBytes)return full;
  const index=geometryQueryIndex(descriptor);
  const pages=new Map<number,{clusters:number[];bytes:number;wanted:boolean}>();
  // Group physical pages, not individual triangles. A selected page carries
  // every required exact cluster on that page; missing branches preserve
  // validated group bounds independent of what pages were selected.
  for(const cluster of full.clusters){
    const group=index.groups+geometryQueryClusterGroup(index,cluster)*64;
    const asset=index.view.getUint32(group+4,true);
    const page=index.view.getUint32(group,true);
    let item=pages.get(page);
    if(item===undefined){item={clusters:[],bytes:0,wanted:false};pages.set(page,item);}
    item.clusters.push(cluster);
    const region=preferredDomains?.[asset];
    const overlaps=region==null||[0,1,2].every(axis=>index.view.getFloat32(group+44+axis*4,true)>=region.min[axis]!&&
      index.view.getFloat32(group+32+axis*4,true)<=region.max[axis]!);
    item.wanted||=preferred[asset]===true&&overlaps;
    item.bytes +=
      GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES +
      4 +
      2 * GI_SCENE_NODE_BYTES +
      (includeInlineCache ? GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_PARTIAL : 0) +
      (index.view.getUint32(index.clusters + cluster * 8 + 4, true) & 65535) *
        (4 + (includeInlineCache ? GI_VG_DIRECT_CORE8_DIR_BYTES_PER_PRIMITIVE : 0));
  }
  const empty=geometryQueryPartialExactCut(full,new Set());
  let bytes=estimateCutBudgetBytes(empty,includeInlineCache);
  const admitted:number[][]=[];
  const orderedPages=[...pages.entries()].sort(([a],[b])=>Number(priorityPages.has(b))-Number(priorityPages.has(a)));
  for(const [page,item] of orderedPages){
    if((!item.wanted&&!priorityPages.has(page))||bytes+item.bytes>maximumBytes)continue;
    admitted.push(item.clusters);bytes+=item.bytes;
  }
  // Subtree frontier size may grow when sparse branches become resident.
  // Rebuild only the bounded CPU candidate (no page request/submit) until the
  // complete exact+missing representation itself fits.
  let count=admitted.length;
  while(true){
    const selected=new Set(admitted.slice(0,count).flat());
    const cut=geometryQueryPartialExactCut(full,selected);
    if(estimateCutBudgetBytes(cut,includeInlineCache)<=maximumBytes)return cut;
    if(count===0)break;
    count=Math.floor(count/2);
  }
  // No room even for the conservative subtree frontier. Preserve omitted
  // whole-asset TLAS roots as explicitly Unknown rather than claiming empty.
  return geometryQueryCut(descriptor,demand(requested.map(()=>false)),"exact");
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
  const buildGroupsY = Math.ceil(totalLeafClusters / 65535);
  const directoryAndHeaderBytes = totalLeafClusters * 148 + totalLeafPrimitives * 4;
  const totalQueryBytes =
    totalLeafPrimitives * (4 + GI_VG_DIRECT_CORE8_DIR_BYTES_PER_PRIMITIVE) +
    totalLeafClusters * (GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES + 4 + 2 * GI_SCENE_NODE_BYTES + GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_FULL);
  if (
    buildGroupsY <= maxWorkgroups &&
    directoryAndHeaderBytes <= maxBinding &&
    totalQueryBytes <= queryBytes * 0.85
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
  private readonly feedbackPages=new Map<VirtualGeometryResidency,Set<number>>();
  private readonly feedbackEpochs=new WeakMap<VirtualGeometryResidency,number>();
  private feedbackRevision=0;
  private feedbackSeenSerial=0;
  private readonly feedbackSeenGroups=new Set<string>();
  private renderedFeedbackRevision=0;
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
    if (need && this.current !== null && this.current.query.standaloneTraceSupported) {
      if (!this.current.query.standaloneTraceReady) {
        void this.current.query.ensureStandaloneTrace().catch(() => undefined);
      }
      if (!this.current.query.solidSpawnTraceReady) {
        void this.current.query.ensureSolidSpawnTrace().catch(() => undefined);
      }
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
      let totalCutBytes = 0;
      for (const cut of pending.cuts) {
        totalClusters += cut!.clusters.length;
        totalPrimitives += cut!.primitiveCount;
        totalCutBytes += estimateCutBudgetBytes(cut!, true);
      }
      const topReserve = estimateTopReserveBytes(pending.source.count);
      const buildGroupsY = totalClusters > 0 ? Math.ceil(totalClusters / 65535) : 0;
      const directoryAndHeaderBytes = totalClusters * 148 + totalPrimitives * 4;
      const totalNeeded = totalCutBytes + topReserve;
      return (
        totalClusters > 0 &&
        buildGroupsY <= maxWorkgroups &&
        directoryAndHeaderBytes <= maxBinding &&
        totalNeeded <= pending.queryBytes
      );
    }
    return null;
  }

  get error(): unknown {
    return this.failure;
  }

  /** Whether `window` stays inside the current domain's inner half (hysteresis). */
  private contains(window: GiLeaseWindow): boolean {
    if(this.current?.support?.scope==="global-exact-assets")return true;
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
    const budgetExpanded=queryBytes>this.lastQueryBytes;
    if (budgetExpanded) {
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
    let stale = this.current !== null && (!this.current.source.isCurrent(command) || productMismatch || invalidLeases || this.current.query.wpoMembershipCurrent===false);
    const outside = this.current === null || !this.contains(input.window);
    if (
      stale &&
      !productMismatch && !invalidLeases &&
      this.current !== null && !this.current.source.isCurrent(command) &&
      this.refreshProvenSource(command, this.current.source, input)
    ) {
      // Refresh the live generation's transforms & TLAS in place even when `outside` is true:
      // `this.current` still serves shadow/GI rays until a centered replacement promotes, so
      // blocking in-place refresh while `outside` freezes moving casters at the stale snapshot.
      this.current.transforms.refresh(command);
      this.current.query.refreshInstanceSource(this.current.source.deltaFor(command),command);
      stale = this.current.query.wpoMembershipCurrent===false;
    }
    if (this.pending !== null) {
      const pendingProductsMismatch = !this.matchesPendingProducts(this.pending,input.products);
      if (pendingProductsMismatch || input.products.length === 0 || (budgetExpanded && this.pending.queryBytes<queryBytes)) {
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
    const budgetUpgrade=budgetExpanded&&this.current?.support?.scope==="partial-exact-assets";
    const newMissingDemand=this.feedbackRevision!==this.renderedFeedbackRevision;
    if ((stale || outside || budgetUpgrade || newMissingDemand) && this.pending === null && input.products.length > 0) {
      // A trailing transaction may still mutate GpuScene before this command finishes; the
      // capture would then fail its own currentness guard. Drop this frame's demand and
      // capture on the next frame, after the transaction committed.
      if (!input.trailingTransactions) {
        // Keep the old exact generation only while its source/product tuple is
        // current. A replacement selects exact asset roots, never a cold proxy.
        const reason: "refresh" | "upgrade" = this.current === null || stale || outside ? "refresh" : "upgrade";
        const tier: "coarse" | "fine" = "fine";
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
    if(pending.budgetBlocked)return;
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

  private matchesPendingProducts(pending:Pending,products:readonly VirtualGeometryResidency[]):boolean {
    return pending.products.length===products.length && pending.products.every((p,i)=>{
      const epoch=pending.productEpochs?.[i];
      return p===products[i]&&p.publicationActive&&(!epoch||
        epoch.slot===p.productTableSlot&&epoch.generation===p.productGeneration&&epoch.assetReferenceBegin===p.assetReferenceBegin);
    });
  }

  qualifiesGeneration(command: GPUCommandContext, products: readonly VirtualGeometryResidency[]): boolean {
    return this.current !== null && this.current.query.leasesValid &&
      this.current.source.isCurrent(command) && this.current.query.wpoMembershipCurrent!==false && this.matchesGenerationProducts(this.current,products);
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
          lease.productGeneration !== prod.productGeneration ||
          lease.assetReferenceBegin !== prod.assetReferenceBegin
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
        lease.productGeneration !== prod.productGeneration ||
        lease.assetReferenceBegin !== prod.assetReferenceBegin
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
    const availableIndexBytes = Math.max(0, queryBytes - estimateTopReserveBytes(source.count));
    const requiredMasks = input.products.map(product=>Array.from({length:geometryQueryIndex(product.descriptor).assetCount},()=>false));
    const productMap=new Map(input.products.map((product,index)=>[product.productTableSlot,index]));
    let unmatchedInstanceCount=0;
    for(let ordinal=0;ordinal<source.count;ordinal++){
      const flags=source.instanceFlags[ordinal]!;
      if((flags & GPU_INSTANCE_FLAGS.VirtualGeometry)===0){
        if((flags&GPU_INSTANCE_FLAGS.Active)!==0)unmatchedInstanceCount++;
        continue;
      }
      const productIndex=productMap.get(source.geometryKeys[ordinal*3]!);
      if(productIndex===undefined){unmatchedInstanceCount++;continue;}
      const product=input.products[productIndex]!;
      const local=source.geometryKeys[ordinal*3+2]!-product.assetReferenceBegin;
      const mask=requiredMasks[productIndex]!;
      if(source.geometryKeys[ordinal*3+1]===product.productGeneration && local>=0&&local<mask.length)mask[local]=true;
      else unmatchedInstanceCount++;
    }
    const fullCuts=input.products.map((product,index)=>geometryQueryCut(product.descriptor,
      requiredMasks[index]!.map(active=>({active,domain:null,maximumError:0})),"exact"));
    const perProductBudget=planExactLeaseProductBudgets(fullCuts,availableIndexBytes,fineErrorIndex,this.requireInlineCache);
    this.renderedFeedbackRevision=this.feedbackRevision;
    for(const product of this.feedbackPages.keys())if(!input.products.includes(product)||
      this.feedbackEpochs.get(product)!==product.productGeneration)this.feedbackPages.delete(product);
    const pending: Pending = {
      tier,
      reason,
      window,
      queryBytes,
      fineErrorIndex,
      source,
      products: [...input.products],
      productEpochs:input.products.map(p=>({slot:p.productTableSlot,generation:p.productGeneration,assetReferenceBegin:p.assetReferenceBegin})),
      sets: [],
      cuts: input.products.map(() => undefined),
      fullCuts,
      selectedErrors: input.products.map(() => 0),
      requiredAssetMasks:requiredMasks,
      unmatchedInstanceCount,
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
          // Budget may omit whole assets; it may never replace physical
          // surfaces with a coarser parent accepted as a hit.
          selectCut: (descriptor, demands) => selectExactLeaseCut(descriptor,requiredMasks[productIndex]!,
            demands.map(demand=>demand.active),perProductBudget[productIndex]!,this.requireInlineCache,this.feedbackPages.get(product),demands.map(demand=>demand.domain))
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
    if (pending.fineErrorIndex >= 4) return false;
    this.fineErrorIndex=pending.fineErrorIndex+1;
    return true;
  }

  private tryBuild(pending: Pending): void {
    if (this.pending !== pending || pending.building || this.stopped || pending.budgetBlocked) {
      return;
    }
    if(!this.matchesPendingProducts(pending,pending.products)){this.abandon(pending);this.resetCutRecovery();return;}
    const cuts = pending.cuts;
    if (cuts.some((cut) => cut === undefined)) {
      return;
    }
    const topReserveBytes = estimateTopReserveBytes(pending.source.count);
    const estimatedTotalBytes = cuts.reduce(
      (total, cut) => total + estimateCutBudgetBytes(cut!, this.requireInlineCache),
      0
    );
    if (estimatedTotalBytes + topReserveBytes > pending.queryBytes) {
      if(this.stepDownFineCut(pending))this.abandon(pending);
      else pending.budgetBlocked=true;
      // Even the legal root/metadata floor does not fit. This candidate
      // remains explicitly pending until a different budget or Product arrives.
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
    const publishedTier = "fine" as const;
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
    const minimumIndexBytes = leases.reduce((total, lease) => {
      const missingCount = lease.cut.missingGroups?.length ?? 0;
      const clusterExtra = this.requireInlineCache
        ? missingCount === 0
          ? GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_FULL
          : GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_PARTIAL
        : 0;
      return (
        total +
        lease.metadataByteLength +
        lease.cut.assets.length * GI_SCENE_ASSET_BYTES +
        lease.cut.clusters.length * (2 * GI_SCENE_NODE_BYTES + clusterExtra) +
        (this.requireInlineCache ? lease.cut.primitiveCount * GI_VG_DIRECT_CORE8_DIR_BYTES_PER_PRIMITIVE : 0)
      );
    }, 0);
    if (minimumIndexBytes + topReserveBytes > pending.queryBytes) {
      for (const lease of leases) lease.release();
      if(this.stepDownFineCut(pending))this.abandon(pending);
      else pending.budgetBlocked=true;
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
            geometryKeys: pending.source.geometryKeys,
            instanceFlags: pending.source.instanceFlags,
            onMissingFeedback:requests=>this.ingestMissingFeedback(pending.source,requests),
            ensureTransformsEncoded: (command) => transforms.encode(command)
          },
          leases,
          pending.queryBytes,
          undefined,
          this.accounting,
          true,
          false,
          // Exact per-asset roots and the complete instance bounds decide ray
          // support. Missing roots are Unknown; camera volume is not ray truth.
          undefined,
          this.accountingOwner,
          this.needStandaloneTrace
        );
        if (this.needStandaloneTrace && query.standaloneTraceSupported) {
          await query.ensureSolidSpawnTrace();
        }
      } catch (error) {
        transforms.destroy();
        if (pending.abandoned || this.pending !== pending || this.stopped) {
          releaseLeasesOnce();
          return;
        }
        if (error instanceof RangeError && this.pending === pending) {
          releaseLeasesOnce();
          if(this.stepDownFineCut(pending))this.abandon(pending);
          else {pending.budgetBlocked=true;pending.building=false;}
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
      if(!this.matchesPendingProducts(pending,pending.products)||!query.leasesValid){
        await query.retire();transforms.destroy();releaseLeasesOnce();this.abandon(pending);this.resetCutRecovery();return;
      }
      const previous = this.current;
      const requiredAssetCount=pending.requiredAssetMasks?.reduce((sum,mask)=>sum+mask.filter(Boolean).length,0)??0;
      const exactAssetCount=leases.reduce((sum,lease)=>{
        const index=geometryQueryIndex(lease.cut.descriptor);
        const missing=new Set((lease.cut.missingGroups??[]).map(group=>index.view.getUint32(index.groups+group*64+4,true)));
        return sum+lease.cut.assets.filter((asset,i)=>asset.active&&!missing.has(i)).length;
      },0);
      const missingSubtreeCount=leases.reduce((sum,lease)=>sum+(lease.cut.missingGroups?.length??0),0);
      const omittedAssetCount=Math.max(0,requiredAssetCount-exactAssetCount);
      const represented=leases.reduce((sum,lease)=>sum+lease.cut.assets.filter(asset=>asset.active).length,0);
      const unrepresentedAssetCount=Math.max(0,requiredAssetCount-represented);
      const unmatched=pending.unmatchedInstanceCount??0;
      const costBreakdown = quantifyGiSceneLeaseCostBreakdown({
        cuts: leases.map((lease) => lease.cut),
        fullCuts: pending.fullCuts,
        instanceCount: pending.source.count,
        queryBudgetBytes: pending.queryBytes,
        includeInlineCache: this.requireInlineCache,
        maxStorageBufferBindingSize: this.device.limits.maxStorageBufferBindingSize,
        vgPageDirect: true
      });
      const support:GiSceneGeometrySupport=Object.freeze({exactAssetCount,omittedAssetCount,unrepresentedAssetCount,unmatchedInstanceCount:unmatched,missingSubtreeCount,
        scope:omittedAssetCount===0&&unmatched===0?"global-exact-assets":"partial-exact-assets",selectionDomain:domain,costBreakdown});
      this.current = Object.freeze({
        serial: ++this.serial,
        tier: publishedTier,
        domain,
        source: pending.source,
        transforms,
        query,
        leases,
        products: pending.sets.map(({ product }) => product),
        support
      });
      this.pending = null;
      for(const [i,lease] of leases.entries()){
        const feedback=this.feedbackPages.get(pending.products[i]!);
        if(feedback!==undefined)for(const page of lease.cut.pages)feedback.delete(page);
      }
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

  private ingestMissingFeedback(source:GeometryQueryInstanceSnapshot,requests:readonly GiMissingSubtreeRequest[]):void {
    const generation=this.current;
    if(this.stopped||generation===null||generation.source!==source||!source.valid||!generation.query.leasesValid)return;
    if(this.feedbackSeenSerial!==generation.serial){this.feedbackSeenSerial=generation.serial;this.feedbackSeenGroups.clear();}
    for(const request of requests){
      const key=String(request.productTableSlot)+"/"+request.productGeneration+"/"+request.groupId;
      if(this.feedbackSeenGroups.has(key))continue;
      const index=generation.leases.findIndex(lease=>lease.productTableSlot===request.productTableSlot&&lease.productGeneration===request.productGeneration);
      if(index<0)continue;
      const lease=generation.leases[index]!,product=generation.products?.[index];
      if(product===undefined||!product.publicationActive||product.productGeneration!==request.productGeneration)continue;
      this.feedbackSeenGroups.add(key);
      let pages=this.feedbackPages.get(product);
      if(pages===undefined||this.feedbackEpochs.get(product)!==product.productGeneration){
        pages=new Set();this.feedbackPages.set(product,pages);this.feedbackEpochs.set(product,product.productGeneration);
      }
      for(const page of geometryQueryMissingGroupPages(lease.cut,request.groupId)){
        if(!pages.has(page)){pages.add(page);this.feedbackRevision++;}
      }
    }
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
