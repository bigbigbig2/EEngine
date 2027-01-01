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
import { GiSceneQuery } from "./GiSceneQuery.js";
import { GI_SCENE_ASSET_BYTES, GI_SCENE_NODE_BYTES, type GiMissingSubtreeRequest } from "./GiSceneIndex.js";

/** Streaming priority window; never a physical ray support domain. */
export interface GiLeaseWindow {
  readonly center: readonly [number, number, number];
  readonly half: number;
}

/** Retained exact geometry and explicit missing subtree support for one scene. */
export interface GiSceneGeneration {
  readonly serial: number;
  readonly source: GeometryQueryInstanceSnapshot;
  readonly transforms: GeometryQueryTransforms;
  readonly query: GiSceneQuery;
  readonly leases: readonly GeometryQueryGeometryLease[];
  readonly products: readonly VirtualGeometryResidency[];
  /** A resource lease is not a full physical coverage certificate. All admitted
   * roots are exact leaves; absent roots remain explicit per-ray Unknown. */
  readonly support: GiSceneGeometrySupport;
}

export interface GiSceneGeometrySupport {
  readonly exactAssetCount: number;
  readonly omittedAssetCount: number;
  readonly unrepresentedAssetCount:number;
  readonly unmatchedInstanceCount: number;
  readonly missingSubtreeCount:number;
  readonly scope: "global-exact-assets" | "partial-exact-assets";
}

// Real retained rigid triangles populate the world visibility occupancy.
// MASK and transparent leaves are represented as unknown occupancy rather
// than fabricated opaque/empty geometry; deforming/unrepresented support
// is conservatively handled by its separate actual world bounds.
const SOURCE_SURFACE_EXCLUDED = GPU_INSTANCE_FLAGS.GeometryPending |
  GPU_INSTANCE_FLAGS.WindAnimated | GPU_INSTANCE_FLAGS.AuthoredSourceHeight;
export function surfaceVoxelizationEligible(flags:number):boolean {
  const required=GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry;
  return (flags&required)===required && (flags&SOURCE_SURFACE_EXCLUDED)===0;
}
interface VoxelSurfaceIntent {
  readonly flags: Uint8Array;
  readonly masks: readonly (readonly boolean[])[];
  readonly products: readonly VirtualGeometryResidency[];
  readonly cuts: (GeometryQueryCut | undefined)[];
  readonly revisions: number[];
  readonly missing: number[][];
  streaming?:GeometryPageStreamingRuntimeV1;
}

interface Pending {
  readonly priorityWindow: GiLeaseWindow;
  readonly queryBytes: number;
  readonly retryIndex: number;
  readonly source: GeometryQueryInstanceSnapshot;
  readonly products: readonly VirtualGeometryResidency[];
  readonly productEpochs: readonly {slot:number;generation:number;assetReferenceBegin:number}[];
  /** Only products whose exact cut exceeds their envelope need GPU priority reduction. */
  readonly sets: (GeometryQueryWorkingSet | null)[];
  readonly cuts: (GeometryQueryCut | undefined)[];
  readonly requiredAssetMasks: readonly (readonly boolean[])[];
  readonly unmatchedInstanceCount:number;
  streaming?: GeometryPageStreamingRuntimeV1;
  readonly requested: boolean[];
  readonly sourceIntent: VoxelSurfaceIntent | null;
  building: boolean;
  abandoned: boolean;
  budgetBlocked?:boolean;
}

export const WORLD_QUERY_DEFAULT_BYTES = 256 * 1024 * 1024;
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

/**
 * Conservative VG-page-direct byte footprint:
 * - `0 B/tri` flat decoded triangle buffer (`resident_bank_0..N` V5 pages read directly).
 * - `4 B/tri` primitive remap word in `directories` + `4 B/tri` mirrored inside `Core8` merged arena = `8 B/tri` total.
 * - Per-cluster extra above `estimateCutIndexBytes` (`180 B/cluster`):
 *   - Partial cut (`missingGroups > 0`, micro-leaf subdivision off): `32 B` `GiClusterDecodeHeader` + `148 B` `Core8` copy + `56 B` outer CWBVH-8 = `236 B/cluster` (`416 B/cluster` total).
 *   - Full exact cut (`missingGroups === 0`, `5`-node / `32`-leaf micro-tree active): `236 B + 912 B = 1,148 B/cluster` (`1,328 B/cluster` total).
 */
const GI_VG_DIRECT_CORE8_DIR_BYTES_PER_PRIMITIVE = 4;
const GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_PARTIAL = 236;
const GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_FULL = 1148;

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
  /** True when standalone `GiSceneQuery.encode()` trace pipelines are required (e.g. independent exact batches). */
  readonly needStandaloneTrace?: boolean;
}

/**
 * World query retention. The source snapshot determines every required exact asset.
 * A fully affordable exact cut is requested directly, with no GPU working set. For
 * partially admitted assets the GPU only chooses streaming priority; every missing
 * exact subtree remains represented as Unknown. Publication and retirement keep one
 * command-consistent geometry generation, never a camera clipmap as ray truth.
 */
export class GiSceneLease {
  private current: GiSceneGeneration | null = null;
  private pending: Pending | null = null;
  private serial = 0;
  private stopped = false;
  private failure: unknown;
  private retryIndex = 0;
  private priorityWindow: GiLeaseWindow | null = null;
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
  private sourceIntent:VoxelSurfaceIntent|null=null;
  private sourceWanted=false;
  private sourceProgressPending=false;
  private readonly retiring = new Set<Promise<void>>();
  private readonly accountingOwner: string;
  private needStandaloneTrace: boolean;

  constructor(
    private readonly device: GPUDevice,
    private readonly scene: GpuScene,
    private readonly accounting: ResourceAccounting | undefined,
    private readonly streaming: () => GeometryPageStreamingRuntimeV1 | undefined,
    options?: GiSceneLeaseOptions
  ) {
    this.accountingOwner = options?.accountingOwner ?? "WorldSceneQuery";
    this.needStandaloneTrace = options?.needStandaloneTrace ?? true;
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
    }
  }

  get generation(): GiSceneGeneration | null {
    return this.current;
  }

  get error(): unknown {
    return this.failure;
  }

  /** Reprioritize a partial cut only when the desired near region changes. */
  private contains(window: GiLeaseWindow): boolean {
    if (this.current?.support.scope === "global-exact-assets") return true;
    const prior = this.priorityWindow;
    return prior !== null && [0,1,2].every(axis =>
      Math.abs(window.center[axis]! - prior.center[axis]!) <= prior.half - window.half
    );
  }

  /** Update retained exact geometry and page demand. The near region never bounds a ray. */
  frame(command: GPUCommandContext, frameIndex: number, input: {
    readonly world: InstanceSetHandle;
    readonly products: readonly VirtualGeometryResidency[];
    readonly window: GiLeaseWindow;
    /** A prepared transaction joins this command's submission and may mutate GpuScene in its
     * pre-finish work, after this frame encoded: a capture here would be stale at finish. */
    readonly trailingTransactions: boolean;
    /** Admitted GPU byte budget for GiSceneQuery metadata + BVH + optional triangle cache. */
    readonly maxQueryBytes?: number;
    readonly surfaceVoxelization?: boolean;
  }): void {
    if (this.stopped) {
      return;
    }
    if (this.failure !== undefined) {
      const error = this.failure;
      this.failure = undefined;
      throw error;
    }
    const queryBytes = Math.max(
      16 * 1024 * 1024,
      input.maxQueryBytes ?? WORLD_QUERY_DEFAULT_BYTES
    );
    const budgetExpanded=queryBytes>this.lastQueryBytes;
    if (budgetExpanded) {
      this.retryIndex = 0;
    }
    this.lastQueryBytes = queryBytes;
    // Another command's uncommitted GpuScene mutation: nothing can be captured this frame.
    if (!this.scene.queryBindingsReadable(command)) {
      return;
    }
    const sourceWanted=input.surfaceVoxelization===true;
    const sourceChanged=sourceWanted!==this.sourceWanted;
    if(sourceChanged){
      this.sourceWanted=sourceWanted;
      if(this.pending!==null)this.abandon(this.pending);
      if(!sourceWanted){this.releaseSourceIntent(this.sourceIntent);this.sourceProgressPending=false;}
    }
    if(sourceWanted&&(this.sourceIntent===null||this.sourcePagesArrived()))
      this.sourceProgressPending=true;
    let sourceMembershipChanged=false;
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
      // `this.current` still serves world query rays until a centered replacement promotes, so
      // blocking in-place refresh while `outside` freezes moving casters at the stale snapshot.
      if(sourceWanted && this.sourceIntent!==null)
        sourceMembershipChanged=this.sourceMembershipChanged(this.sourceIntent,this.current.source,command);
      if(sourceMembershipChanged)this.sourceProgressPending=true;
      this.current.transforms.refresh(command);
      this.current.query.refreshInstanceSource(this.current.source.deltaFor(command),command);
      stale = this.current.query.wpoMembershipCurrent===false;
    }
    if (this.pending !== null) {
      const pendingProductsMismatch = !this.matchesPendingProducts(this.pending,input.products);
      if (sourceMembershipChanged || pendingProductsMismatch || input.products.length === 0 || (budgetExpanded && this.pending.queryBytes<queryBytes)) {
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
    if ((stale || outside || budgetUpgrade || newMissingDemand || sourceChanged || sourceMembershipChanged || this.sourceProgressPending) && this.pending === null && input.products.length > 0) {
      // A trailing transaction may still mutate GpuScene before this command finishes; the
      // capture would then fail its own currentness guard. Drop this frame's demand and
      // capture on the next frame, after the transaction committed.
      if (!input.trailingTransactions) {
        // Keep the old exact generation only while its source/product tuple is
        // current. A replacement selects exact asset roots, never a cold proxy.
        this.begin(command, input, queryBytes);
      }
      return;
    }
    const pending = this.pending;
    if (pending === null || pending.building || pending.abandoned) {
      return;
    }
    if (!pending.source.isCurrent(command)) {
      // Do not livelock-abandon an in-flight window-shift or partial page-selection build on continuous
      // non-structural rigid-body motion; refresh the pending snapshot in place instead.
      if (
        !(
          this.refreshProvenSource(command, pending.source, input) &&
          (pending.sourceIntent===null || !this.sourceMembershipChanged(pending.sourceIntent,pending.source,command))
        )
      ) {
        this.abandon(pending);
        // The actual candidate source changed structurally. Its next replacement
        // gets a fresh budget retry ladder; a budget-only retry never comes here.
        this.resetCutRecovery();
        return;
      }
    }
    if(pending.budgetBlocked)return;
    let missingCuts = false;
    for (let index = 0; index < pending.products.length; index++) {
      const cut = pending.cuts[index];
      if (cut === undefined) {
        pending.sets[index]!.encode(command, frameIndex);
        missingCuts = true;
      } else {
        this.requestCut(pending, index);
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
      pending.sets.map(async (set, index) => {
        if (set === null || pending.cuts[index] !== undefined || pending.abandoned) return;
        // This producer only computes a priority cut. The pending publication
        // owns all streaming intent (including products with direct cuts).
        const cut = await set.consumeCompleted(frameIndex - 2);
        if (pending.abandoned || this.pending !== pending || this.stopped ||
            pending.sets[index] !== set || pending.cuts[index] !== undefined) return;
        if (cut !== undefined) {
          pending.cuts[index] = cut;
          pending.sets[index] = null;
          set.retire();
          this.requestCut(pending, index);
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

  /** The snapshot has the sole journal and ordinal/product/lifetime proof. */
  private refreshProvenSource(
    command: GPUCommandContext, source: GeometryQueryInstanceSnapshot,
    input: { readonly trailingTransactions: boolean }
  ): boolean {
    return !input.trailingTransactions && source.refreshInPlace(command, true);
  }

  /** Query page intent belongs to the candidate, not its priority computation. */
  private requestCut(pending: Pending, index: number): void {
    const streaming = this.streaming();
    if (pending.streaming !== streaming) {
      pending.streaming?.withdrawQueryConsumer(pending);
      pending.streaming = streaming;
      pending.requested.fill(false);
    }
    const product = pending.products[index]!, cut = pending.cuts[index];
    if (streaming === undefined || cut === undefined || !product.publicationActive) return;
    const intent=pending.sourceIntent;
    if(intent!==null){
      if(intent.streaming!==streaming){
        intent.streaming?.withdrawQueryConsumer(intent);
        intent.streaming=streaming;
        intent.cuts.fill(undefined);
      }
      if(intent.cuts[index]===undefined){
        const directory=geometryQueryIndex(cut.descriptor);
        const pages=new Set<number>();
        const mask=intent.masks[index]!;
        for(const cluster of cut.clusters){
          const row=directory.clusters+cluster*8;
          const primitives=directory.view.getUint32(row+4,true)&65535;
          if(directory.view.getUint32(row,true)!==0xffffffff||primitives===0||primitives>128)continue;
          const group=directory.groups+geometryQueryClusterGroup(directory,cluster)*64;
          if(mask[directory.view.getUint32(group+4,true)])pages.add(directory.view.getUint32(group,true));
        }
        const sourceCut={...cut,pages:[...pages].sort((a,b)=>a-b)};
        intent.cuts[index]=sourceCut;
        if(sourceCut.pages.length>0)streaming.requestQueryCut(product,sourceCut,performance.now(),intent);
      }
    }
    // Only actual missing-ray feedback authorizes additional query pages.
    // Raster/other consumers may already have made exact pages resident.
    // A full affordable metadata cut must not itself trigger a full scene
    // streaming request.
    const feedback = this.feedbackPages.get(product);
    if (feedback === undefined) return;
    const pages = cut.pages.filter(page => feedback.has(page));
    if (pages.length === 0) return;
    if (!pending.requested[index] || !product.queryPagesAvailable(pages)) {
      // requestQueryCut reads only descriptor/pages; preserve the selected
      // query geometry cut and restrict its streaming intent to observed demand.
      streaming.requestQueryCut(product, { ...cut, pages }, performance.now(), pending, pending.requested[index]);
      pending.requested[index] = true;
    }

  }

  private releaseSourceIntent(intent:VoxelSurfaceIntent|null):void {
    if(intent===null)return;
    intent.streaming?.withdrawQueryConsumer(intent);
    if(this.sourceIntent===intent)this.sourceIntent=null;
  }

  private sourceMembershipChanged(intent:VoxelSurfaceIntent,source:GeometryQueryInstanceSnapshot,command:GPUCommandContext):boolean {
    if(intent.flags.length!==source.count)return true;
    const ordinals=source.deltaFor(command)?.ordinals;
    if(ordinals!==null&&ordinals!==undefined){
      return ordinals.some(ordinal=>Boolean(intent.flags[ordinal])!==surfaceVoxelizationEligible(source.instanceFlags[ordinal]!));
    }
    return source.instanceFlags.some((flags,ordinal)=>Boolean(intent.flags[ordinal])!==surfaceVoxelizationEligible(flags));
  }

  // Poll only the per-Product committed content revisions, not all requested
  // pages on every frame. A newly resident selected page is the sole IO trigger.
  private sourcePagesArrived():boolean {
    const intent=this.sourceIntent;
    if(intent===null)return false;
    if(intent.streaming!==this.streaming())return true;
    let arrived=false;
    for(let i=0;i<intent.products.length;i++){
      const product=intent.products[i]!;
      if(intent.revisions[i]===product.contentRevision||!product.queryPagesAvailable([]))continue;
      intent.revisions[i]=product.contentRevision;
      if(intent.missing[i]!.some(page=>product.queryPagesAvailable([page])))arrived=true;
    }
    return arrived;
  }

  private publishSourceIntent(pending:Pending,cuts:readonly GeometryQueryCut[]):void {
    const next=pending.sourceIntent;
    if(next===null)return;
    for(let i=0;i<next.products.length;i++){
      const retained=new Set(cuts[i]!.pages);
      next.missing[i]=(next.cuts[i]?.pages??[]).filter(page=>!retained.has(page));
      // Do not miss a page committed while the asynchronous BVH was building.
      next.revisions[i]=-1;
    }
    this.releaseSourceIntent(this.sourceIntent);
    this.sourceIntent=next;
    this.sourceProgressPending=false;
  }

  private releaseCandidateDemand(pending: Pending): void {
    for (const set of pending.sets) set?.retire();
    pending.streaming?.withdrawQueryConsumer(pending);
    pending.streaming = undefined;
    if(pending.sourceIntent!==this.sourceIntent)this.releaseSourceIntent(pending.sourceIntent);
  }

  /** Cold diagnosis of a genuinely uncurrent source, including what the pending owner is waiting for. */
  describeStaleSource(products: readonly VirtualGeometryResidency[], trailing: boolean): string {
    const pending = this.pending;
    const productMismatch = this.current !== null && !this.matchesGenerationProducts(this.current, products);
    return `products=${productMismatch ? "changed" : "same"},trailing=${trailing},pending=${pending ? pending.building ? "building" : pending.cuts.filter(Boolean).length + "/" + pending.products.length + "cuts" : "none"}`;
  }

  private matchesPendingProducts(pending:Pending,products:readonly VirtualGeometryResidency[]):boolean {
    return pending.products.length===products.length && pending.products.every((p,i)=>{
      const epoch=pending.productEpochs[i]!;
      return p===products[i]&&p.publicationActive&&
        epoch.slot===p.productTableSlot&&epoch.generation===p.productGeneration&&epoch.assetReferenceBegin===p.assetReferenceBegin;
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
    return generation.leases.length === products.length &&
      generation.products.length === products.length &&
      products.every((prod, i) => {
        const lease = generation.leases[i]!;
        return generation.products[i] === prod && prod.publicationActive &&
          lease.productTableSlot === prod.productTableSlot &&
          lease.productGeneration === prod.productGeneration &&
          lease.assetReferenceBegin === prod.assetReferenceBegin;
      });
  }

  private begin(
    command: GPUCommandContext,
    input: Parameters<GiSceneLease["frame"]>[2],
    queryBytes: number
  ): void {
    const { center, half } = input.window;
    const extent = half * 1.5;
    const priorityWindow = { center, half: extent };
    const retryIndex = this.retryIndex;
    // The frame's own field patch may hold GpuScene's pending mutation (encoded before world query);
    // the snapshot then captures that candidate inside this same command.
    const mutation = this.scene.queryBindingsReadable() ? undefined : command;
    const source = new GeometryQueryInstanceSnapshot(this.device, this.scene, input.world, this.accounting, mutation);
    source.encode(command);
    const availableIndexBytes = Math.max(0, queryBytes - estimateTopReserveBytes(source.count));
    const requiredMasks = input.products.map(product=>Array.from({length:geometryQueryIndex(product.descriptor).assetCount},()=>false));
    const sourceMasks=input.surfaceVoxelization===true?requiredMasks.map(mask=>mask.map(()=>false)):null;
    const sourceFlags=sourceMasks===null?null:Uint8Array.from(source.instanceFlags,flags=>Number(surfaceVoxelizationEligible(flags)));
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
      if(source.geometryKeys[ordinal*3+1]===product.productGeneration && local>=0&&local<mask.length){
        mask[local]=true;
        if(sourceFlags?.[ordinal]===1)sourceMasks![productIndex]![local]=true;
      }
      else unmatchedInstanceCount++;
    }
    const fullCuts=input.products.map((product,index)=>geometryQueryCut(product.descriptor,
      requiredMasks[index]!.map(active=>({active,domain:null,maximumError:0})),"exact"));
    const perProductBudget=planExactLeaseProductBudgets(fullCuts,availableIndexBytes,retryIndex,true);
    this.renderedFeedbackRevision=this.feedbackRevision;
    for(const product of this.feedbackPages.keys())if(!input.products.includes(product)||
      this.feedbackEpochs.get(product)!==product.productGeneration)this.feedbackPages.delete(product);
    const pending: Pending = {
      priorityWindow,
      queryBytes,
      retryIndex,
      source,
      products: [...input.products],
      productEpochs:input.products.map(p=>({slot:p.productTableSlot,generation:p.productGeneration,assetReferenceBegin:p.assetReferenceBegin})),
      sets: input.products.map(() => null),
      cuts: fullCuts.map((cut,i) => estimateCutBudgetBytes(cut,true) <= perProductBudget[i]! ? cut : undefined),
      requiredAssetMasks:requiredMasks,
      sourceIntent:sourceMasks===null?null:{
        flags:sourceFlags!,masks:sourceMasks,products:[...input.products],
        cuts:input.products.map(()=>undefined),revisions:input.products.map(()=>-1),
        missing:input.products.map(()=>[])
      },
      unmatchedInstanceCount,
      requested: input.products.map(() => false),
      building: false,
      abandoned: false
    };
    this.pending = pending;
    const domain = {
      min: [center[0] - extent, center[1] - extent, center[2] - extent] as [number, number, number],
      max: [center[0] + extent, center[1] + extent, center[2] + extent] as [number, number, number]
    };
    if (pending.cuts.every(cut => cut !== undefined)) return;
    pending.building = true;
    // Full-fit products already have the authoritative CPU exact cut. Never
    // allocate their GPU demand/reduction/readback rings just to rediscover it.
    void Promise.allSettled(input.products.map(async (product, productIndex) => {
      if (pending.cuts[productIndex] !== undefined) return null;
      return GeometryQueryWorkingSet.create(this.device, source, product, {
        domain,
        voxelSize: half / 8,
        errorFraction: 0,
        receiver: [...center] as [number, number, number],
        angularFootprint: 0,
        maximumBytes: Math.max(64 * 1024 * 1024, queryBytes),
        selectCut: (descriptor, demands) => selectExactLeaseCut(descriptor,requiredMasks[productIndex]!,
          demands.map(demand=>demand.active),perProductBudget[productIndex]!,true,this.feedbackPages.get(product),demands.map(demand=>demand.domain))
      });
    })).then(results => {
      const error = results.find((item): item is PromiseRejectedResult => item.status === "rejected");
      if (pending.abandoned || this.pending !== pending || this.stopped || error !== undefined) {
        for (const item of results) if (item.status === "fulfilled") item.value?.retire();
        if (error !== undefined && this.pending === pending && !this.stopped) {
          this.abandon(pending);
          this.failure = error.reason;
        }
        return;
      }
      for (let i = 0; i < results.length; i++) {
        const item = results[i]!;
        if (item.status === "fulfilled") pending.sets[i] = item.value;
      }
      pending.building = false;
    });
  }

  private resetCutRecovery(): void {
    this.retryIndex = 0;
  }

  private stepDownFineCut(pending: Pending): boolean {
    if (pending.retryIndex >= 4) return false;
    this.retryIndex=pending.retryIndex+1;
    return true;
  }

  private tryBuild(pending: Pending): void {
    if (this.pending !== pending || pending.building || this.stopped || pending.budgetBlocked) {
      return;
    }
    if(!this.matchesPendingProducts(pending,pending.products)){this.abandon(pending);this.resetCutRecovery();return;}
    if (pending.cuts.some(cut => cut === undefined)) return;
    // Freeze only the committed resident subset. Every omitted branch becomes
    // a bounded missing-subtree leaf instead of delaying all exact queries.
    // If a page transaction is currently in flight, its candidate is not
    // readable asynchronously; retry after it publishes.
    if (!pending.products.every(product => product.queryPagesAvailable([]))) return;
    const cuts = pending.cuts.map((selected, index) => {
      const cut = selected!, product = pending.products[index]!;
      if (product.queryPagesAvailable(cut.pages)) return cut;
      const available = new Set(cut.pages.filter(page => product.queryPagesAvailable([page])));
      const directory = geometryQueryIndex(cut.descriptor);
      return geometryQueryPartialExactCut(cut, new Set(cut.clusters.filter(cluster => {
        const group = directory.groups + geometryQueryClusterGroup(directory,cluster) * 64;
        return available.has(directory.view.getUint32(group,true));
      })));
    });
    // Do not repeatedly rebuild exactly the same immutable acceleration
    // structure while IO for genuine missing feedback is still pending.
    const previous = this.current;
    if (previous !== null && this.recoveringGeneration !== previous &&
        previous.source.valid && previous.source.count === pending.source.count && previous.query.leasesValid &&
        previous.query.wpoMembershipCurrent && this.matchesGenerationProducts(previous,pending.products) &&
        previous.source.currentContentRevision === pending.source.currentContentRevision &&
        previous.leases.every((lease,index) => {
          const cut = cuts[index]!;
          return lease.cut.assets.length === cut.assets.length &&
            lease.cut.assets.every((asset,i) => asset.active === cut.assets[i]!.active) &&
            lease.cut.clusters.length === cut.clusters.length &&
            lease.cut.clusters.every((cluster,i) => cluster === cut.clusters[i]);
        })) {
      const stillMissingFeedback = pending.products.some((product,index) => {
        const feedback = this.feedbackPages.get(product);
        return pending.cuts[index]!.pages.some(page => feedback?.has(page) && !product.queryPagesAvailable([page]));
      });
      if (!stillMissingFeedback) {
        this.priorityWindow = pending.priorityWindow;
        this.publishSourceIntent(pending,cuts);
        this.abandon(pending);
      }
      return;
    }
    const topReserveBytes = estimateTopReserveBytes(pending.source.count);
    const estimatedTotalBytes = cuts.reduce(
      (total, cut) => total + estimateCutBudgetBytes(cut!, true),
      0
    );
    if (estimatedTotalBytes + topReserveBytes > pending.queryBytes) {
      if(this.stepDownFineCut(pending))this.abandon(pending);
      else { pending.budgetBlocked=true; this.releaseCandidateDemand(pending); }
      // Even the legal root/metadata floor does not fit. This candidate
      // remains explicitly pending until a different budget or Product arrives.
      return;
    }
    const leases: GeometryQueryGeometryLease[] = [];
    try {
      for (let index = 0; index < pending.products.length; index++) {
        leases.push(pending.products[index]!.retainQueryGeometry(undefined, undefined, cuts[index]!));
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
      if (!pending.products.every((product, index) => product.queryPagesAvailable(cuts[index]!.pages))) {
        return;
      }
      throw error;
    }
    const minimumIndexBytes = leases.reduce((total, lease) => {
      const missingCount = lease.cut.missingGroups?.length ?? 0;
      const clusterExtra = missingCount === 0
        ? GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_FULL
        : GI_VG_DIRECT_CLUSTER_EXTRA_BYTES_PARTIAL;
      return (
        total +
        lease.metadataByteLength +
        lease.cut.assets.length * GI_SCENE_ASSET_BYTES +
        lease.cut.clusters.length * (2 * GI_SCENE_NODE_BYTES + clusterExtra) +
        lease.cut.primitiveCount * GI_VG_DIRECT_CORE8_DIR_BYTES_PER_PRIMITIVE
      );
    }, 0);
    if (minimumIndexBytes + topReserveBytes > pending.queryBytes) {
      for (const lease of leases) lease.release();
      if(this.stepDownFineCut(pending))this.abandon(pending);
      else { pending.budgetBlocked=true; this.releaseCandidateDemand(pending); }
      return;
    }
    pending.building = true;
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
      } catch (error) {
        transforms.destroy();
        if (pending.abandoned || this.pending !== pending || this.stopped) {
          releaseLeasesOnce();
          return;
        }
        if (error instanceof RangeError && this.pending === pending) {
          releaseLeasesOnce();
          if(this.stepDownFineCut(pending))this.abandon(pending);
          else {pending.budgetBlocked=true;pending.building=false;this.releaseCandidateDemand(pending);}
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
      const requiredAssetCount=pending.requiredAssetMasks.reduce((sum,mask)=>sum+mask.filter(Boolean).length,0);
      const exactAssetCount=leases.reduce((sum,lease)=>{
        const index=geometryQueryIndex(lease.cut.descriptor);
        const missing=new Set((lease.cut.missingGroups??[]).map(group=>index.view.getUint32(index.groups+group*64+4,true)));
        return sum+lease.cut.assets.filter((asset,i)=>asset.active&&!missing.has(i)).length;
      },0);
      const missingSubtreeCount=leases.reduce((sum,lease)=>sum+(lease.cut.missingGroups?.length??0),0);
      const omittedAssetCount=Math.max(0,requiredAssetCount-exactAssetCount);
      const represented=leases.reduce((sum,lease)=>sum+lease.cut.assets.filter(asset=>asset.active).length,0);
      const unrepresentedAssetCount=Math.max(0,requiredAssetCount-represented);
      const unmatched=pending.unmatchedInstanceCount;
      const support:GiSceneGeometrySupport=Object.freeze({exactAssetCount,omittedAssetCount,unrepresentedAssetCount,unmatchedInstanceCount:unmatched,missingSubtreeCount,
        scope:omittedAssetCount===0&&unmatched===0&&pending.source.pendingInstanceCount===0?"global-exact-assets":"partial-exact-assets"});
      this.current = Object.freeze({
        serial: ++this.serial,
        source: pending.source,
        transforms,
        query,
        leases,
        products: pending.products,
        support
      });
      this.pending = null;
      this.priorityWindow = pending.priorityWindow;
      for(const [i,lease] of leases.entries()){
        const feedback=this.feedbackPages.get(pending.products[i]!);
        if(feedback!==undefined)for(const page of lease.cut.pages)feedback.delete(page);
      }
      // Keep unresolved feedback eligible for the next generation instead of
      // consuming its revision when only some requested pages have arrived.
      if (this.feedbackPages.size > 0 && [...this.feedbackPages.values()].some(pages => pages.size > 0)) {
        this.feedbackRevision++;
      }
      this.publishSourceIntent(pending,cuts);
      this.releaseCandidateDemand(pending);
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
      const lease=generation.leases[index]!,product=generation.products[index];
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
    this.releaseCandidateDemand(pending);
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
    this.releaseSourceIntent(this.sourceIntent);
    if (this.current !== null) this.release(this.current, this.lastFence);
    this.current = null;
    this.priorityWindow = null;
    await Promise.all(this.retiring);
  }
}
