import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { captureAmortizationOff, captureOverrideState } from "../../devtools/CaptureOverrides.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationPriority, PipelineCompilationQueue, lazyPipelineShaderModule } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { GeometryQueryGeometryLease, VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import {
  giWorldSdfComposeWgsl,
  giWorldSdfLocalInstancesWgsl,
  giWorldSdfTablePatchWgsl,
  GI_WORLD_FINE_TABLE_TOTAL_WORDS,
  GI_WORLD_LOCAL_INST_MAX,
  GI_WORLD_LOCAL_INST_THIN_SOFT_CAP,
  GI_WORLD_LOCAL_THIN_NEAR_RADIUS_M,
  GI_WORLD_SDF_ATLAS_DEPTH,
  GI_WORLD_SDF_ATLAS_HEIGHT,
  GI_WORLD_SDF_ATLAS_WIDTH,
  GI_WORLD_SDF_B_COMPOSE,
  GI_WORLD_SDF_COARSE_PLUS_FAR_ATLAS_DEPTH,
  GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS,
  GI_WORLD_SDF_COARSE_VOXEL,
  GI_WORLD_SDF_FAR_TABLE_DIM_XZ,
  GI_WORLD_SDF_FAR_TABLE_DIM_Y,
  GI_WORLD_SDF_FAR_TABLE_SLOTS,
  GI_WORLD_SDF_FAR_VOXEL,
  GI_WORLD_SDF_FINE_VOXEL,
  GI_WORLD_SDF_K_COMPOSE,
  GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED,
  GI_WORLD_SDF_PAGE_UNKNOWN,
  GI_WORLD_SDF_REQUEST_WORDS,
  GI_WORLD_SDF_TABLE_DIM,
  GI_WORLD_SDF_TABLE_SLOTS,
  GI_WORLD_SDF_WORKGROUP,
} from "../../shaders/gi/gi_world_sdf.js";
import { giBuildWorldSdfAssetDirectory, type GiWorldSdfAssetDirectory } from "./GiAssetDistance.js";
import { GI_SCENE_INSTANCE_LIMIT } from "../../shaders/gi/gi_scene_query.js";
import {
  GI_DYNAMIC_MASK_WORDS,
  GI_DIRTY_EVENT_TRANSFORM,
  giDirtyBoxEventMask,
  type GiDirtyBox,
} from "./GiDynamicClassifier.js";
import type { GiSceneGeneration } from "./GiSceneLease.js";

/** Page span (world metres spanned by one tile) per level: 7 sample intervals (the mesh
 * SDF brick span) times that level's voxel size (0.10 m fine -> 0.70 m, 0.50 m coarse -> 3.50 m, 2.00 m far -> 14.00 m). */
export type GiWorldSdfLevel = 0 | 1 | 2;
export type GiWorldSdfTableDims = number | readonly [number, number, number];
const VOXEL_SIZE: readonly [number, number, number] = [
  Math.fround(GI_WORLD_SDF_FINE_VOXEL),
  Math.fround(GI_WORLD_SDF_COARSE_VOXEL),
  Math.fround(GI_WORLD_SDF_FAR_VOXEL),
];
const TILE_SPAN = 7;
const PAGE_SPAN: readonly [number, number, number] = [
  Math.fround(VOXEL_SIZE[0] * TILE_SPAN),
  Math.fround(VOXEL_SIZE[1] * TILE_SPAN),
  Math.fround(VOXEL_SIZE[2] * TILE_SPAN),
];
const LEVEL_DIMS: readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
] = [
  [GI_WORLD_SDF_TABLE_DIM, GI_WORLD_SDF_TABLE_DIM, GI_WORLD_SDF_TABLE_DIM],
  [GI_WORLD_SDF_TABLE_DIM, GI_WORLD_SDF_TABLE_DIM, GI_WORLD_SDF_TABLE_DIM],
  [GI_WORLD_SDF_FAR_TABLE_DIM_XZ, GI_WORLD_SDF_FAR_TABLE_DIM_Y, GI_WORLD_SDF_FAR_TABLE_DIM_XZ],
];
const TOTAL_TABLE_SLOTS = GI_WORLD_SDF_TABLE_SLOTS + GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS;

export type GiWorldSdfPageCoord = readonly [number, number, number];
type GiWorldSdfRequest = { readonly coord: GiWorldSdfPageCoord; readonly level: GiWorldSdfLevel };

function resolveTableDims(dim: GiWorldSdfTableDims): readonly [number, number, number] {
  return typeof dim === "number" ? [dim, dim, dim] : dim;
}

function giWorldSdfContains(coord: GiWorldSdfPageCoord, origin: GiWorldSdfPageCoord, dim: GiWorldSdfTableDims): boolean {
  const [dimX, dimY, dimZ] = resolveTableDims(dim);
  const halfX = Math.floor(dimX / 2);
  const halfY = Math.floor(dimY / 2);
  const halfZ = Math.floor(dimZ / 2);
  const offsetX = coord[0] - origin[0] + halfX;
  const offsetY = coord[1] - origin[1] + halfY;
  const offsetZ = coord[2] - origin[2] + halfZ;
  return offsetX >= 0 && offsetX < dimX && offsetY >= 0 && offsetY < dimY && offsetZ >= 0 && offsetZ < dimZ;
}

/** Integer page coordinate containing `worldPosition` for `level`'s page span. Exported
 * for the scroll-request unit tests. */
export function giWorldSdfPageCoord(worldPosition: readonly [number, number, number], level: GiWorldSdfLevel): GiWorldSdfPageCoord {
  const span = PAGE_SPAN[level];
  return [Math.floor(worldPosition[0] / span), Math.floor(worldPosition[1] / span), Math.floor(worldPosition[2] / span)];
}

/**
 * Hysteresis-stabilised ring-window origin (Schmitt deadband): once an origin is established,
 * an axis only scrolls when the camera moves more than `(hysteresisPages + 0.5) * pageSpan`
 * away from the current origin page's centre. Eliminates boundary chatter during small camera
 * orbits/wobbles while preserving ample fine/coarse/far SDF radius in every direction.
 */
export function giWorldSdfStableOrigin(
  previous: GiWorldSdfPageCoord | null,
  worldPosition: readonly [number, number, number],
  level: GiWorldSdfLevel,
  hysteresisPages = level === 0 ? 2 : 1
): GiWorldSdfPageCoord {
  const target = giWorldSdfPageCoord(worldPosition, level);
  if (previous === null || hysteresisPages <= 0) {
    return target;
  }
  const span = PAGE_SPAN[level];
  const threshold = (hysteresisPages + 0.5) * span;
  const pick = (axis: 0 | 1 | 2): number => {
    const center = (previous[axis] + 0.5) * span;
    return Math.abs(worldPosition[axis] - center) > threshold ? target[axis] : previous[axis];
  };
  return [pick(0), pick(1), pick(2)];
}

/**
 * Pure ring-scroll logic (no GPU, no allocation): the page coordinates that are inside the
 * `dim` window centred at `next` but were NOT inside the window centred at `previous`
 * (same `dim`, isotropic or `[dimX, dimY, dimZ]`). `previous === null` (cold start / lease regeneration)
 * means "everything in `next`'s window is new". Exported standalone so it can be unit-tested without a device.
 */
export function giWorldSdfScrollRequests(previous: GiWorldSdfPageCoord | null, next: GiWorldSdfPageCoord,
  dim: GiWorldSdfTableDims, forward?: readonly [number, number, number]): GiWorldSdfPageCoord[] {
  const [dimX, dimY, dimZ] = resolveTableDims(dim);
  const halfX = Math.floor(dimX / 2);
  const halfY = Math.floor(dimY / 2);
  const halfZ = Math.floor(dimZ / 2);
  const requests: GiWorldSdfPageCoord[] = [];
  const prevX = previous !== null ? previous[0] - halfX : 0;
  const prevY = previous !== null ? previous[1] - halfY : 0;
  const prevZ = previous !== null ? previous[2] - halfZ : 0;
  for (let dz = -halfZ; dz <= dimZ - 1 - halfZ; dz++) {
    const cz = next[2] + dz;
    const zIn = previous !== null && cz >= prevZ && cz < prevZ + dimZ;
    for (let dy = -halfY; dy <= dimY - 1 - halfY; dy++) {
      const cy = next[1] + dy;
      const yzIn = zIn && cy >= prevY && cy < prevY + dimY;
      for (let dx = -halfX; dx <= dimX - 1 - halfX; dx++) {
        const cx = next[0] + dx;
        if (yzIn && cx >= prevX && cx < prevX + dimX) continue;
        requests.push([cx, cy, cz]);
      }
    }
  }
  // Frustum-forward + center-out priority (G7 Layer 2): compose forward-facing pages closest
  // to the camera first (0.25x effective dist^2) so walking down corridors never leaves
  // forward fine SDF pages UNKNOWN and falling back to 0.4 m coarse voxels.
  const fx = forward?.[0] ?? 0;
  const fy = forward?.[1] ?? 0;
  const fz = forward?.[2] ?? 0;
  const hasForward = fx * fx + fy * fy + fz * fz > 1e-6;
  const score = (c: GiWorldSdfPageCoord): number => {
    const dx = c[0] - next[0];
    const dy = c[1] - next[1];
    const dz = c[2] - next[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (!hasForward) return d2;
    const isForward = dx * fx + dy * fy + dz * fz > 0;
    if (d2 <= 48) return isForward ? d2 - 0.1 : d2;
    return isForward ? d2 * 0.25 + 48 : d2 + 48;
  };
  requests.sort((a, b) => score(a) - score(b));
  return requests;
}

/** Toroidal ring-table slot for a page coordinate (Euclidean mod, isotropic or `[dimX, dimY, dimZ]`). */
export function giWorldSdfRingSlot(coord: GiWorldSdfPageCoord, dim: GiWorldSdfTableDims): number {
  const [dimX, dimY, dimZ] = resolveTableDims(dim);
  const wrap = (v: number, d: number) => ((v % d) + d) % d;
  return (wrap(coord[2], dimZ) * dimY + wrap(coord[1], dimY)) * dimX + wrap(coord[0], dimX);
}

/** Retain the highest-priority request per live slot, separately for each level (L0, L1, L2). */
export function giWorldSdfCompactRequests(
  pending: GiWorldSdfRequest[],
  origins: readonly [GiWorldSdfPageCoord | null, GiWorldSdfPageCoord | null, (GiWorldSdfPageCoord | null)?],
  dim: number,
  seen?: Uint8Array
): void {
  const slots = dim ** 3;
  const farDims: readonly [number, number, number] = [dim, Math.min(dim, GI_WORLD_SDF_FAR_TABLE_DIM_Y), dim];
  const farSlots = farDims[0] * farDims[1] * farDims[2];
  const totalSlots = 2 * slots + farSlots;
  const bitset = seen !== undefined && seen.length >= totalSlots ? seen : new Uint8Array(totalSlots);
  bitset.fill(0);
  let count = 0;
  for (const request of pending) {
    const origin = origins[request.level] ?? null;
    const levelDim: GiWorldSdfTableDims = request.level === 2 ? farDims : dim;
    if (origin === null || !giWorldSdfContains(request.coord, origin, levelDim)) {
      continue;
    }
    const base = request.level === 0 ? 0 : request.level === 1 ? slots : 2 * slots;
    const key = base + giWorldSdfRingSlot(request.coord, levelDim);
    if (bitset[key] === 0) {
      bitset[key] = 1;
      pending[count++] = request;
    }
  }
  pending.length = count;
}

/**
 * Deduplicates packed page-table reset words (`(((level << 30) | slot) >>> 0)`) in-place using
 * a dedicated bitset independent of `giWorldSdfCompactRequests` (Card C C5), guaranteeing
 * `pendingResets.length <= 2 * slots + farSlots` so scroll + dirty-box overlap on the same ring slot
 * can never overflow or truncate unique reset entries.
 */
export function giWorldSdfCompactTableResets(
  pendingResets: number[],
  slots = GI_WORLD_SDF_TABLE_SLOTS,
  seen?: Uint8Array,
  farSlots = GI_WORLD_SDF_FAR_TABLE_SLOTS
): void {
  if (pendingResets.length <= 1) return;
  const total = 2 * slots + farSlots;
  const bitset = seen !== undefined && seen.length >= total ? seen : new Uint8Array(total);
  bitset.fill(0);
  let count = 0;
  for (let i = 0; i < pendingResets.length; i++) {
    const packed = pendingResets[i]! >>> 0;
    const level = (packed >>> 30) & 3;
    const slot = packed & 0x3fffffff;
    const maxLevelSlots = level === 2 ? farSlots : slots;
    if (level > 2 || slot >= maxLevelSlots) continue;
    const idx = (level === 0 ? 0 : level === 1 ? slots : 2 * slots) + slot;
    if (bitset[idx] === 0) {
      bitset[idx] = 1;
      pendingResets[count++] = packed;
    }
  }
  pendingResets.length = count;
}

/**
 * Pairs `generation.leases` with their owning `VirtualGeometryResidency` products by
 * `(productTableSlot, productGeneration)` identity rather than raw array index (Card C C3),
 * surviving same-length product reordering and rejecting stale/mismatched product lists.
 */
export function giPairProductsWithLeases(
  generation: GiSceneGeneration,
  products: readonly VirtualGeometryResidency[]
): { readonly product: VirtualGeometryResidency; readonly lease: GeometryQueryGeometryLease }[] | null {
  const out: { product: VirtualGeometryResidency; lease: GeometryQueryGeometryLease }[] = [];
  for (let i = 0; i < generation.leases.length; i++) {
    const lease = generation.leases[i]!;
    let matched: VirtualGeometryResidency | undefined;
    const genProd = generation.products?.[i];
    if (
      genProd !== undefined &&
      genProd.publicationActive &&
      genProd.productTableSlot === lease.productTableSlot &&
      genProd.productGeneration === lease.productGeneration &&
      products.some(
        (p) =>
          p === genProd ||
          (p.publicationActive &&
            p.productTableSlot === lease.productTableSlot &&
            p.productGeneration === lease.productGeneration)
      )
    ) {
      matched = genProd;
    } else {
      matched = products.find(
        (p) =>
          p.publicationActive &&
          p.productTableSlot === lease.productTableSlot &&
          p.productGeneration === lease.productGeneration
      );
    }
    if (matched === undefined) {
      return null;
    }
    out.push({ product: matched, lease });
  }
  return out;
}

function atlasDimensions(): readonly [number, number, number] {
  return [GI_WORLD_SDF_ATLAS_WIDTH, GI_WORLD_SDF_ATLAS_HEIGHT, GI_WORLD_SDF_ATLAS_DEPTH];
}

interface Pipelines {
  readonly compose: GPUComputePipeline;
  readonly tablePatch: GPUComputePipeline;
  readonly clearLocalInstances: GPUComputePipeline;
  readonly buildLocalInstances: GPUComputePipeline;
}
const pipelines = new WeakMap<GPUDevice, Promise<Pipelines>>();

async function compile(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<Pipelines> {
  let pending = pipelines.get(device);
  if (pending === undefined) {
    const composeModule = lazyPipelineShaderModule(device,()=>({ label: "GI world SDF compose (r8unorm 3D)", code: giWorldSdfComposeWgsl() }));
    const patchModule = lazyPipelineShaderModule(device,()=>({ label: "GI world SDF table patch", code: giWorldSdfTablePatchWgsl() }));
    const localModule = lazyPipelineShaderModule(device,()=>({ label: "GI world SDF local instances (F5)", code: giWorldSdfLocalInstancesWgsl() }));
    const compileQueue = PipelineCompilationQueue.forDevice(device);
    pending = Promise.all([
      compileQueue.run(() => device.createComputePipelineAsync({ label: "GI world SDF compose", layout: "auto",
        compute: { module: composeModule(), entryPoint: "gi_world_sdf_compose" } }), "GI/world SDF compose", priority),
      compileQueue.run(() => device.createComputePipelineAsync({ label: "GI world SDF table patch", layout: "auto",
        compute: { module: patchModule(), entryPoint: "gi_world_sdf_table_patch" } }), "GI/world SDF table patch", priority),
      compileQueue.run(() => device.createComputePipelineAsync({ label: "GI world SDF clear local instances", layout: "auto",
        compute: { module: localModule(), entryPoint: "gi_world_sdf_clear_local_instances" } }), "GI/world SDF clear local instances", priority),
      compileQueue.run(() => device.createComputePipelineAsync({ label: "GI world SDF build local instances", layout: "auto",
        compute: { module: localModule(), entryPoint: "gi_world_sdf_build_local_instances" } }), "GI/world SDF build local instances", priority),
    ]).then(([compose, tablePatch, clearLocalInstances, buildLocalInstances]) => ({
      compose,
      tablePatch,
      clearLocalInstances,
      buildLocalInstances,
    }));
    pipelines.set(device, pending);
    void pending.catch(() => { pipelines.delete(device); });
  }
  return pending;
}

/**
 * G1 step 2 owner: world sparse SDF composition. Builds the per-generation asset
 * directory (mip 0 + mip 2), maintains two independent ring page tables (fine/coarse) and
 * their dedicated atlas regions, and composes up to `GI_WORLD_SDF_B_COMPOSE` tiles per
 * frame from newly-scrolled-in page requests. Not wired to any tracer or visible output
 * yet (G1 steps 3-4): `GiRenderer.encode` calls `compose()` purely to build and exercise
 * this subsystem; `frame.active` stays false regardless.
 *
 * See `gi_world_sdf.ts`'s file header for the three deliberate, explicitly flagged
 * simplifications (dedicated non-shared atlas per level; conservative-nearest instead of
 * trilinear asset sampling; `r8uint` instead of `r8unorm` atlas format).
 */
export class GiWorldSdf {
  private readonly device: GPUDevice;
  private readonly accounting: ResourceAccounting | undefined;
  private readonly handles: ResourceHandle[] = [];
  private readonly fineTable: GPUBuffer;
  private readonly coarseTable: GPUBuffer;
  private readonly fineAtlas: GPUTexture;
  private readonly coarseAtlas: GPUTexture;
  private readonly fineAtlasView: GPUTextureView;
  private readonly coarseAtlasView: GPUTextureView;
  private readonly linearSampler: GPUSampler;
  private readonly windowUniform: GPUBuffer;
  private readonly requests: GPUBuffer;
  private readonly patchSlotsBuffer: GPUBuffer;
  private readonly patchCountUniform: GPUBuffer;
  private readonly dynamicMaskBuffer: GPUBuffer;
  private readonly dummySdfBlob: GPUBuffer;
  private readonly localBuildUniform: GPUBuffer;
  private readonly localBuildScratchBuf = new ArrayBuffer(32);
  private readonly localBuildScratchF32 = new Float32Array(this.localBuildScratchBuf);
  private readonly localBuildScratchU32 = new Uint32Array(this.localBuildScratchBuf);
  private readonly fineTableLocal: Uint32Array<ArrayBuffer>;
  private readonly coarseTableLocal: Uint32Array<ArrayBuffer>;
  private readonly pendingTableResets: number[] = [];
  private readonly bindGroups = new GpuBindGroupCache(32);
  private readonly patchCountScratch = new Uint32Array(4);
  private readonly windowScratch = new Int32Array(8);
  private readonly requestsScratch = new Uint32Array(GI_WORLD_SDF_B_COMPOSE * GI_WORLD_SDF_REQUEST_WORDS);
  private directory: GiWorldSdfAssetDirectory | null = null;
  private directoryGeneration = -1;
  private directoryKey = "";
  private directoryContentRevision = -1;
  private directoryPending: Promise<void> | null = null;
  private directoryPendingSerial = -1;
  private directoryAbort: AbortController | null = null;
  private latestObservedSerial = -1;
  private readonly pendingDirectoryDestroys = new Set<Promise<void>>();
  private readonly zeroWindowUniform = new Int32Array(8);
  private readonly atlasBytes: number;
  private previousOrigin: readonly [
    GiWorldSdfPageCoord | null,
    GiWorldSdfPageCoord | null,
    GiWorldSdfPageCoord | null,
  ] = [null, null, null];
  private readonly backlog: GiWorldSdfRequest[] = [];
  private readonly backlogSlots = new Uint8Array(TOTAL_TABLE_SLOTS);
  private readonly resetSlots = new Uint8Array(TOTAL_TABLE_SLOTS);
  private backlogNeedsCompaction = false;
  private pipeline: GPUComputePipeline | null = null;
  private tablePatchPipeline: GPUComputePipeline | null = null;
  private clearLocalInstancesPipeline: GPUComputePipeline | null = null;
  private buildLocalInstancesPipeline: GPUComputePipeline | null = null;
  private pipelinePending: Promise<void> | null = null;
  private localInstancesInitialized = false;
  private lastLocalOverrideRevision = -1;
  private initialComposeDone = false;
  private coarseAndFarOnlyMode = false;
  private qualifiedTraceCommand:GPUCommandContext|null=null;
  private qualifiedTraceSerial=-1;
  /** Current broad trace resources were encoded for this actual generation.
   * Page-local Unknown still remains unknown; this is not whole-window/root
   * coverage or a scene escape certificate. */
  qualifiedTraceReady(command:GPUCommandContext,lease?:number):boolean{
    return !command.closed&&this.qualifiedTraceCommand===command&&
      (lease===undefined||lease===this.qualifiedTraceSerial)&&this.ready&&
      !this.coarseAndFarOnlyMode&&this.localInstancesInitialized&&
      !captureAmortizationOff("revert.gi-local-obb-sdf-f5");
  }
  /** A static cache update may be skipped while the actual distance-field
   * source remains unchanged. Publication belongs to the current command,
   * not to whether another owner happened to encode a compute pass. */
  canRepublishSettledTrace(generation:GiSceneGeneration):boolean{
    return this.ready&&!this.coarseAndFarOnlyMode&&this.localInstancesInitialized&&
      !this.hasPendingWork(generation)&&!captureAmortizationOff("revert.gi-local-obb-sdf-f5");
  }
  republishSettledTrace(command:GPUCommandContext,generation:GiSceneGeneration):boolean{
    if(!this.canRepublishSettledTrace(generation))return false;
    this.publishQualifiedTrace(command,generation.serial);
    return this.qualifiedTraceReady(command,generation.serial);
  }
  get broadQualificationReceipt(){
    return {commandId:this.qualifiedTraceCommand?.id??null,lease:this.qualifiedTraceSerial,
      ready:this.ready,coarseOnly:this.coarseAndFarOnlyMode,localReady:this.localInstancesInitialized,
      directoryGeneration:this.directoryGeneration,pendingPatches:this.pendingTableResets.length,
      backlog:this.pendingBacklog,tilesComposed:this.tilesComposed,hasFineWindow:this.previousOrigin[0]!==null};
  }
  private publishQualifiedTrace(command:GPUCommandContext,serial:number):void{
    if(command.closed||!this.ready||this.directoryGeneration!==serial||
      this.coarseAndFarOnlyMode||!this.localInstancesInitialized||
      this.pendingTableResets.length!==0||captureAmortizationOff("revert.gi-local-obb-sdf-f5"))return;
    this.qualifiedTraceCommand=command;this.qualifiedTraceSerial=serial;
    const invalidate=()=>{if(this.qualifiedTraceCommand===command)this.qualifiedTraceCommand=null;};
    command.observeSubmission({submitted:fence=>{void fence.catch(invalidate);},aborted:invalidate,failed:invalidate});
  }
  private farTilesComposed = 0;
  private farWindowActive = false;
  private diagnosticResetPending = false;
  private stopped = false;
  /** True while the active generation's instance count exceeds `GI_SCENE_INSTANCE_LIMIT` (Card C C3);
   * clears automatically once a subsequent generation returns within capacity. */
  currentInstanceOverflow = false;
  private lastOverflowSerial = -1;
  /** Cumulative count of distinct generations whose instance count exceeded `GI_SCENE_INSTANCE_LIMIT`. */
  instanceOverflowGenerations = 0;
  tilesComposed = 0;
  localTilesInvalidated = 0;
  compileError: string | null = null;

  private constructor(device: GPUDevice, accounting: ResourceAccounting | undefined) {
    this.device = device;
    this.accounting = accounting;
    // COPY_SRC added for G1 step 5 diagnostics (the gi-sdf-trace-sponza oracle reads these
    // back to compare against CPU-decoded expectations). No functional effect on the
    // compose/trace kernels themselves.
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const texture = (label: string, depth: number): GPUTexture => {
      const [width, height] = atlasDimensions();
      // Wave 3 + Card C USGRF: [256, 256, 96] fine (6.00 MiB) + [256, 256, 160] coarse+far (10.00 MiB = 6.00 MiB L1 + 4.00 MiB L2)
      // r8unorm 3D textures enabling 1-tap hardware-trilinear textureSampleLevel and direct r8unorm 3D storage write.
      const value = device.createTexture({ label, size: [width, height, depth], format: "r8unorm", dimension: "3d",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
      if (accounting !== undefined) {
        this.handles.push(accounting.created({ kind: "texture", category: "resident", owner: "GI/world SDF", label,
          bytes: width * height * depth }, value));
      }
      return value;
    };
    this.fineTable = device.createBuffer({ label: "GI world SDF fine page table", size: GI_WORLD_FINE_TABLE_TOTAL_WORDS * 4, usage });
    this.coarseTable = device.createBuffer({
      label: "GI world SDF coarse+far page table",
      size: 2 * GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS * 4,
      usage,
    });
    this.fineAtlas = texture("GI/world SDF fine atlas", GI_WORLD_SDF_ATLAS_DEPTH);
    this.coarseAtlas = texture("GI/world SDF coarse+far atlas", GI_WORLD_SDF_COARSE_PLUS_FAR_ATLAS_DEPTH);
    const [atlasW, atlasH, fineAtlasD] = atlasDimensions();
    this.atlasBytes = atlasW * atlasH * (fineAtlasD + GI_WORLD_SDF_COARSE_PLUS_FAR_ATLAS_DEPTH);
    this.fineAtlasView = this.fineAtlas.createView();
    this.coarseAtlasView = this.coarseAtlas.createView();
    this.linearSampler = device.createSampler({
      label: "GI/world SDF trilinear sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge",
    });
    this.windowUniform = device.createBuffer({ label: "GI world SDF ring window", size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.windowUniform, 0, this.zeroWindowUniform);
    this.requests = device.createBuffer({ label: "GI world SDF requests",
      size: GI_WORLD_SDF_B_COMPOSE * GI_WORLD_SDF_REQUEST_WORDS * 4, usage });
    this.patchSlotsBuffer = device.createBuffer({ label: "GI world SDF table patch slots",
      size: TOTAL_TABLE_SLOTS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.patchCountUniform = device.createBuffer({ label: "GI world SDF table patch count",
      size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.dynamicMaskBuffer = device.createBuffer({ label: "GI world SDF dynamic mask",
      size: GI_DYNAMIC_MASK_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.dynamicMaskBuffer, 0, new Uint32Array(GI_DYNAMIC_MASK_WORDS));
    this.dummySdfBlob = device.createBuffer({ label: "GI world SDF dummy asset blob",
      size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.localBuildUniform = device.createBuffer({ label: "GI world SDF local instances uniform",
      size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    if (accounting !== undefined) {
      for (const buffer of [
        this.fineTable, this.coarseTable, this.windowUniform, this.requests,
        this.patchSlotsBuffer, this.patchCountUniform, this.dynamicMaskBuffer,
        this.dummySdfBlob, this.localBuildUniform
      ]) {
        this.handles.push(accounting.created({ kind: "buffer", category: "resident", owner: "GI/world SDF",
          label: buffer.label, bytes: buffer.size }, buffer));
      }
    }
    this.fineTableLocal = new Uint32Array(GI_WORLD_FINE_TABLE_TOTAL_WORDS);
    this.fineTableLocal.subarray(0, GI_WORLD_SDF_TABLE_SLOTS).fill(GI_WORLD_SDF_PAGE_UNKNOWN);
    this.coarseTableLocal = new Uint32Array(2 * GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS);
    this.coarseTableLocal.subarray(0, GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS).fill(GI_WORLD_SDF_PAGE_UNKNOWN);
    device.queue.writeBuffer(this.fineTable, 0, this.fineTableLocal);
    device.queue.writeBuffer(this.coarseTable, 0, this.coarseTableLocal);
  }

  static prewarm(
    device: GPUDevice,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    return compile(device, priority).then(() => undefined);
  }

  static async create(device: GPUDevice, accounting?: ResourceAccounting): Promise<GiWorldSdf> {
    const minStorageBuffers = 10;
    const minStorageTextures = 2;
    const maxBuffers = device.limits?.maxStorageBuffersPerShaderStage ?? minStorageBuffers;
    const maxTextures = device.limits?.maxStorageTexturesPerShaderStage ?? minStorageTextures;
    if (maxBuffers < minStorageBuffers || maxTextures < minStorageTextures) {
      throw new Error(
        `GI/world SDF requires maxStorageBuffersPerShaderStage >= ${minStorageBuffers} (got ${maxBuffers}) and maxStorageTexturesPerShaderStage >= ${minStorageTextures} (got ${maxTextures})`
      );
    }
    const owner = new GiWorldSdf(device, accounting);
    owner.pipelinePending = compile(device).then((compiled) => {
      if (owner.stopped) return;
      owner.pipeline = compiled.compose;
      owner.tablePatchPipeline = compiled.tablePatch;
      owner.clearLocalInstancesPipeline = compiled.clearLocalInstances;
      owner.buildLocalInstancesPipeline = compiled.buildLocalInstances;
    }, (error) => {
      owner.compileError = String((error as { message?: string } | undefined)?.message ?? error);
    }).finally(() => { owner.pipelinePending = null; });
    return owner;
  }

  get byteLength(): number {
    return (
      this.fineTable.size +
      this.coarseTable.size +
      this.atlasBytes +
      this.windowUniform.size +
      this.requests.size +
      this.patchSlotsBuffer.size +
      this.patchCountUniform.size +
      this.dynamicMaskBuffer.size +
      this.dummySdfBlob.size +
      this.localBuildUniform.size +
      (this.directory?.bytes ?? 0)
    );
  }

  /** Read-only page tables + pre-created 3D atlas views + trilinear sampler + ring-window uniform + unified asset SDF blob. */
  get tracingResources(): {
    readonly fineTable: GPUBuffer;
    readonly coarseTable: GPUBuffer;
    readonly fineAtlas: GPUTexture;
    readonly coarseAtlas: GPUTexture;
    readonly fineAtlasView: GPUTextureView;
    readonly coarseAtlasView: GPUTextureView;
    readonly linearSampler: GPUSampler;
    readonly window: GPUBuffer;
    readonly sdfBlob: GPUBuffer;
  } {
    return {
      fineTable: this.fineTable,
      coarseTable: this.coarseTable,
      fineAtlas: this.fineAtlas,
      coarseAtlas: this.coarseAtlas,
      fineAtlasView: this.fineAtlasView,
      coarseAtlasView: this.coarseAtlasView,
      linearSampler: this.linearSampler,
      window: this.windowUniform,
      sdfBlob: this.directory?.blob ?? this.dummySdfBlob,
    };
  }

  /**
   * Advances the per-generation asset directory (rebuilt only when the lease generation's
   * serial changes — the directory is immutable for a generation, matching anchor A5's
   * "每 serial 一次 World"), refreshes the ring windows from `cameraWorld`, drains up to
   * `GI_WORLD_SDF_B_COMPOSE` backlog requests this frame, and dispatches the compose
   * kernel for them. No-op while the asset directory or compose pipeline is still
   * compiling, or when the generation's real instance count exceeds the shared top-level
   * index's admitted capacity.
   */
  /** Uploads the G3a dynamic-instance bitset (2048 u32 = 8 KiB) to skip dynamic instances during compose. */
  setDynamicMask(mask: Uint32Array): void {
    if (this.stopped) return;
    const words = Math.min(mask.length, GI_DYNAMIC_MASK_WORDS);
    this.device.queue.writeBuffer(this.dynamicMaskBuffer, 0, mask.buffer as ArrayBuffer, mask.byteOffset, words * 4);
  }

  private setLocalMirrorEntry(level: GiWorldSdfLevel, slot: number, entry: number): void {
    if (level === 0) {
      this.fineTableLocal[slot] = entry;
      if (entry === GI_WORLD_SDF_PAGE_UNKNOWN) {
        this.fineTableLocal[GI_WORLD_SDF_TABLE_SLOTS + slot] = GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED;
      }
      return;
    }
    const idx = level === 1 ? slot : GI_WORLD_SDF_TABLE_SLOTS + slot;
    this.coarseTableLocal[idx] = entry;
    if (entry === GI_WORLD_SDF_PAGE_UNKNOWN) {
      this.coarseTableLocal[GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS + idx] = GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED;
    }
  }

  /**
   * G3a local SDF invalidation: marks every fine/coarse/far page overlapping any transform/visibility
   * dirty box (expanded by 1 brick band width) as UNKNOWN (anchor A3) and prepends them to the
   * front of `backlog` for priority re-composition without clearing unaffected tiles.
   */
  invalidateBoxes(boxes: readonly GiDirtyBox[]): number {
    this.qualifiedTraceCommand=null;
    if (this.stopped || boxes.length === 0) return 0;
    const priority: GiWorldSdfRequest[] = [];
    const seen = new Set<string>();
    let invalidated = 0;

    for (const box of boxes) {
      if ((giDirtyBoxEventMask(box) & GI_DIRTY_EVENT_TRANSFORM) === 0) continue;
      for (const level of [0, 1, 2] as const) {
        const origin = this.previousOrigin[level];
        if (origin === null) continue;
        const [dimX, dimY, dimZ] = LEVEL_DIMS[level];
        const halfX = Math.floor(dimX / 2);
        const halfY = Math.floor(dimY / 2);
        const halfZ = Math.floor(dimZ / 2);
        const span = PAGE_SPAN[level];
        const band = VOXEL_SIZE[level] * 4;
        const p0x = Math.max(origin[0] - halfX, Math.floor((box.min[0] - band) / span));
        const p1x = Math.min(origin[0] + (dimX - 1 - halfX), Math.floor((box.max[0] + band) / span));
        const p0y = Math.max(origin[1] - halfY, Math.floor((box.min[1] - band) / span));
        const p1y = Math.min(origin[1] + (dimY - 1 - halfY), Math.floor((box.max[1] + band) / span));
        const p0z = Math.max(origin[2] - halfZ, Math.floor((box.min[2] - band) / span));
        const p1z = Math.min(origin[2] + (dimZ - 1 - halfZ), Math.floor((box.max[2] + band) / span));
        for (let pz = p0z; pz <= p1z; pz++) {
          for (let py = p0y; py <= p1y; py++) {
            for (let px = p0x; px <= p1x; px++) {
              const key = `${level}:${px},${py},${pz}`;
              if (seen.has(key)) continue;
              seen.add(key);
              const slot = giWorldSdfRingSlot([px, py, pz], LEVEL_DIMS[level]);
              this.setLocalMirrorEntry(level, slot, GI_WORLD_SDF_PAGE_UNKNOWN);
              this.pendingTableResets.push((((level << 30) | slot) >>> 0));
              priority.push({ coord: [px, py, pz], level });
              invalidated++;
            }
          }
        }
      }
    }
    if (invalidated > 0) {
      this.backlog.unshift(...priority);
      this.backlogNeedsCompaction = true;
      this.localTilesInvalidated += invalidated;
    }
    return invalidated;
  }

  private enqueueLiveInPlaceRefresh(): void {
    const fineOrigin = this.previousOrigin[0];
    const coarseOrigin = this.previousOrigin[1];
    const farOrigin = this.previousOrigin[2];
    if ((!this.coarseAndFarOnlyMode && fineOrigin === null) || coarseOrigin === null || farOrigin === null) {
      this.resetLiveTablesColdStart();
      return;
    }
    const fineRefresh =
      !this.coarseAndFarOnlyMode && fineOrigin !== null
        ? giWorldSdfScrollRequests(null, fineOrigin, LEVEL_DIMS[0])
        : [];
    const coarseRefresh = giWorldSdfScrollRequests(null, coarseOrigin, LEVEL_DIMS[1]);
    const farRefresh = giWorldSdfScrollRequests(null, farOrigin, LEVEL_DIMS[2]);
    const maxLen = Math.max(fineRefresh.length, coarseRefresh.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < fineRefresh.length) this.backlog.push({ coord: fineRefresh[i]!, level: 0 });
      if (i < coarseRefresh.length) this.backlog.push({ coord: coarseRefresh[i]!, level: 1 });
    }
    for (let i = 0; i < farRefresh.length; i++) {
      this.backlog.push({ coord: farRefresh[i]!, level: 2 });
    }
    this.backlogNeedsCompaction = true;
  }

  private resetLiveTablesColdStart(): void {
    this.initialComposeDone = false;
    this.farTilesComposed = 0;
    this.farWindowActive = false;
    this.localInstancesInitialized = false;
    this.fineTableLocal.fill(GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED);
    this.fineTableLocal.subarray(0, GI_WORLD_SDF_TABLE_SLOTS).fill(GI_WORLD_SDF_PAGE_UNKNOWN);
    this.fineTableLocal.subarray(2 * GI_WORLD_SDF_TABLE_SLOTS).fill(0);
    this.coarseTableLocal.fill(GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED);
    this.coarseTableLocal.subarray(0, GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS).fill(GI_WORLD_SDF_PAGE_UNKNOWN);
    this.device.queue.writeBuffer(this.fineTable, 0, this.fineTableLocal);
    this.device.queue.writeBuffer(this.coarseTable, 0, this.coarseTableLocal);
    this.device.queue.writeBuffer(this.windowUniform, 0, this.zeroWindowUniform);
    this.previousOrigin = [null, null, null];
  }

  private writeWindowUniform(): void {
    const fineOrigin = this.previousOrigin[0];
    const coarseOrigin = this.previousOrigin[1];
    const farOrigin = this.previousOrigin[2];
    const fy16 = (farOrigin?.[1] ?? 0) & 0xffff;
    const fx16 = (farOrigin?.[0] ?? 0) & 0xffff;
    const fz16 = (farOrigin?.[2] ?? 0) & 0xffff;
    const localEnabled = !captureAmortizationOff("revert.gi-local-obb-sdf-f5");
    this.lastLocalOverrideRevision = captureOverrideState().revision;
    this.windowScratch[0] = fineOrigin?.[0] ?? 0;
    this.windowScratch[1] = fineOrigin?.[1] ?? 0;
    this.windowScratch[2] = fineOrigin?.[2] ?? 0;
    this.windowScratch[3] =
      ((fineOrigin !== null ? 1 : 0) |
        (farOrigin !== null && this.farWindowActive ? 2 : 0) |
        (coarseOrigin !== null ? 4 : 0) |
        8 |
        (localEnabled ? 16 : 0) |
        (fy16 << 16)) |
      0;
    this.windowScratch[4] = coarseOrigin?.[0] ?? 0;
    this.windowScratch[5] = coarseOrigin?.[1] ?? 0;
    this.windowScratch[6] = coarseOrigin?.[2] ?? 0;
    this.windowScratch[7] = (fx16 | (fz16 << 16)) | 0;
    this.device.queue.writeBuffer(this.windowUniform, 0, this.windowScratch);
  }

  /** Requests a full cold-start World SDF table & origin reset on the next `compose()` (Card C C7 diagnostic revisit). */
  requestDiagnosticReset(): void {
    this.diagnosticResetPending = true;
  }

  compose(command: GPUCommandContext, generation: GiSceneGeneration,
    products: readonly VirtualGeometryResidency[],
    cameraWorld: readonly [number, number, number],
    cameraForward?: readonly [number, number, number],
    sharedPass?: GPUComputePassEncoder,
    hasDynamicInstances = false,
    options?: { readonly localGeometryOnly?: boolean; readonly coarseAndFarOnly?: boolean }): void {
    if (this.stopped) return;
    this.qualifiedTraceCommand=null;
    const coarseOnly=options?.coarseAndFarOnly===true;
    // Re-enabling the actual near distance source after a coarse-only
    // reference is a real cold fine-window birth, never a steady 64-tile
    // scroll. Preserve existing coarse/far pages; only the missing fine
    // source enters the existing cold compose budget.
    if(this.coarseAndFarOnlyMode&&!coarseOnly&&this.previousOrigin[0]===null)this.initialComposeDone=false;
    this.coarseAndFarOnlyMode = coarseOnly;
    this.latestObservedSerial = Math.max(this.latestObservedSerial, generation.serial);
    if (this.diagnosticResetPending) {
      this.diagnosticResetPending = false;
      this.backlog.length = 0;
      this.pendingTableResets.length = 0;
      this.tilesComposed = 0;
      this.resetLiveTablesColdStart();
    }
    if (generation.source.count > GI_SCENE_INSTANCE_LIMIT) {
      // The shared top-level index (GiSceneQuery.ts) caps its leaf count at GI_SCENE_INSTANCE_LIMIT;
      // refuse composition AND clear live tables so an overflowing generation never borrows stale prior-generation tiles,
      // while allowing seamless recovery as soon as a newer generation drops back to <= GI_SCENE_INSTANCE_LIMIT (Card C C3).
      this.currentInstanceOverflow = true;
      if (this.lastOverflowSerial !== generation.serial) {
        this.lastOverflowSerial = generation.serial;
        this.instanceOverflowGenerations++;
      }
      this.directoryAbort?.abort();
      this.backlog.length = 0;
      this.pendingTableResets.length = 0;
      if (
        this.tilesComposed > 0 ||
        this.previousOrigin[0] !== null ||
        this.previousOrigin[1] !== null ||
        this.previousOrigin[2] !== null
      ) {
        this.tilesComposed = 0;
        this.directoryGeneration = -1;
        this.resetLiveTablesColdStart();
      }
      // Do NOT end `sharedPass`: when supplied, GiRenderer transfers pass ownership to GiSurfaceCache.step().
      return;
    }
    this.currentInstanceOverflow = false;
    generation.query.ensureTopLevelBuilt(command);
    if (this.directoryPending !== null && this.directoryPendingSerial !== generation.serial) {
      this.directoryAbort?.abort();
    }
    if (this.directoryGeneration !== generation.serial && this.directoryPending === null) {
      const paired = giPairProductsWithLeases(generation, products);
      if (paired !== null) {
        const nextKeyParts: string[] = [];
        for (const lease of generation.leases) {
          let activeMask = "";
          for (const [local, demand] of lease.cut.assets.entries()) {
            if (demand.active) {
              activeMask += `${local},`;
            }
          }
          nextKeyParts.push(`${lease.productTableSlot}:${lease.productGeneration}:${lease.assetReferenceBegin}:[${activeMask}]`);
        }
        nextKeyParts.push(`tier:${generation.tier}`);
        const nextKey = nextKeyParts.join("|");
        const nextRevision = generation.source.currentContentRevision;
        if (this.directory !== null && this.directoryKey === nextKey) {
          this.directoryGeneration = generation.serial;
          if (this.directoryContentRevision !== nextRevision) {
            this.directoryContentRevision = nextRevision;
            // When only dynamic instance transforms changed (`localGeometryOnly`), GiRenderer already
            // called `invalidateBoxes(g3aStep.sdfDirtyBoxes)` for macro-occluder motion — do NOT wipe
            // and re-compose the entire 3-level World SDF clipmap every frame!
            if (!options?.localGeometryOnly) {
              this.backlog.length = 0;
              this.pendingTableResets.length = 0;
              if (
                (this.coarseAndFarOnlyMode || this.previousOrigin[0] !== null) &&
                this.previousOrigin[1] !== null &&
                this.previousOrigin[2] !== null
              ) {
                this.enqueueLiveInPlaceRefresh();
              } else {
                this.resetLiveTablesColdStart();
              }
            }
          }
        } else {
          const builtSerial = generation.serial;
          const abortController = new AbortController();
          this.directoryAbort = abortController;
          this.directoryPendingSerial = builtSerial;
          const maxDirectoryBytes = Math.min(
            96 * 1024 * 1024,
            Math.floor(this.device.limits.maxStorageBufferBindingSize * 0.75)
          );
          const pendingJob = giBuildWorldSdfAssetDirectory(
            this.device,
            paired,
            maxDirectoryBytes,
            abortController.signal,
            this.accounting,
            generation.tier === "coarse"
          ).then((directory) => {
            if (
              this.stopped ||
              abortController.signal.aborted ||
              this.currentInstanceOverflow ||
              builtSerial < this.latestObservedSerial ||
              builtSerial <= this.directoryGeneration
            ) {
              directory.destroy();
              return;
            }
            const previousDirectory = this.directory;
            const canRefreshInPlace =
              previousDirectory !== null &&
              (this.coarseAndFarOnlyMode || this.previousOrigin[0] !== null) &&
              this.previousOrigin[1] !== null &&
              this.previousOrigin[2] !== null;
            this.directory = directory;
            this.directoryGeneration = builtSerial;
            this.directoryKey = nextKey;
            this.directoryContentRevision = nextRevision;
            this.localInstancesInitialized = false;
            this.backlog.length = 0;
            this.pendingTableResets.length = 0;
            this.bindGroups.clear();
            if (canRefreshInPlace) {
              this.enqueueLiveInPlaceRefresh();
            } else {
              this.resetLiveTablesColdStart();
            }
            if (previousDirectory !== null) {
              previousDirectory.markRetired?.();
              const retirePromise = this.device.queue
                .onSubmittedWorkDone()
                .catch(() => undefined)
                .then(() => {
                  previousDirectory.destroy();
                });
              this.pendingDirectoryDestroys.add(retirePromise);
              void retirePromise.finally(() => {
                this.pendingDirectoryDestroys.delete(retirePromise);
              });
            }
          }, () => undefined).finally(() => {
            if (this.directoryPending === pendingJob) {
              this.directoryPending = null;
              this.directoryPendingSerial = -1;
            }
            if (this.directoryAbort === abortController) {
              this.directoryAbort = null;
            }
          });
          this.directoryPending = pendingJob;
        }
      }
    }
    if (
      this.directory === null ||
      this.directoryGeneration !== generation.serial ||
      this.pipeline === null ||
      this.tablePatchPipeline === null ||
      this.clearLocalInstancesPipeline === null ||
      this.buildLocalInstancesPipeline === null
    ) {
      return;
    }

    let originChanged = false;
    const fineNew: GiWorldSdfRequest[] = [];
    const coarseNew: GiWorldSdfRequest[] = [];
    const farNew: GiWorldSdfRequest[] = [];
    const nextOrigins: [
      GiWorldSdfPageCoord | null,
      GiWorldSdfPageCoord | null,
      GiWorldSdfPageCoord | null,
    ] = [this.previousOrigin[0], this.previousOrigin[1], this.previousOrigin[2]];
    const coarseAndFarOnly = options?.coarseAndFarOnly === true;
    const activeLevels: readonly (0 | 1 | 2)[] = coarseAndFarOnly ? [1, 2] : [0, 1, 2];
    for (const level of activeLevels) {
      const previous = this.previousOrigin[level];
      const origin = giWorldSdfStableOrigin(previous, cameraWorld, level);
      if (previous === null || previous[0] !== origin[0] || previous[1] !== origin[1] || previous[2] !== origin[2]) {
        const target = level === 0 ? fineNew : level === 1 ? coarseNew : farNew;
        const dims = LEVEL_DIMS[level];
        for (const coord of giWorldSdfScrollRequests(previous, origin, dims, cameraForward)) {
          const slot = giWorldSdfRingSlot(coord, dims);
          this.setLocalMirrorEntry(level, slot, GI_WORLD_SDF_PAGE_UNKNOWN);
          if (previous !== null) {
            this.pendingTableResets.push((((level << 30) | slot) >>> 0));
          }
          target.push({ coord, level });
        }
        nextOrigins[level] = origin;
        originChanged = true;
      }
    }
    if (originChanged) {
      this.previousOrigin = nextOrigins;
    }
    if (fineNew.length > 0 || coarseNew.length > 0 || farNew.length > 0) {
      // Compose the immediate near-field fine sphere (up to 1536 fine pages = ~4.8 m radius,
      // 3 cold-start batches) strictly BEFORE coarse/far pages so near-camera rays never hit
      // uncomposed near-field fine UNKNOWN. Interleave L2 far pages across the remaining L0/L1
      // stream so L2 populates promptly while `farWindowActive` stays false until initial L2 pages finish.
      const fineLead = !this.initialComposeDone ? Math.min(fineNew.length, 1536) : 0;
      const ordered: GiWorldSdfRequest[] = [];
      for (let i = 0; i < fineLead; i++) {
        ordered.push(fineNew[i]!);
      }
      const remFine = fineNew.length - fineLead;
      const maxLen = Math.max(remFine, coarseNew.length);
      let farCursor = 0;
      for (let i = 0; i < maxLen; i++) {
        if (i < remFine) {
          ordered.push(fineNew[fineLead + i]!);
        }
        if (i < coarseNew.length) {
          ordered.push(coarseNew[i]!);
        }
        if ((i & 3) === 3 && farCursor < farNew.length) {
          ordered.push(farNew[farCursor++]!);
        }
      }
      while (farCursor < farNew.length) {
        ordered.push(farNew[farCursor++]!);
      }
      this.backlog.unshift(...ordered);
    }
    const overrideRev = captureOverrideState().revision;
    if (originChanged || overrideRev !== this.lastLocalOverrideRevision) {
      this.writeWindowUniform();
    }
    if (originChanged || this.backlogNeedsCompaction) {
      giWorldSdfCompactRequests(this.backlog, this.previousOrigin, GI_WORLD_SDF_TABLE_DIM, this.backlogSlots);
      this.backlogNeedsCompaction = false;
    }

    if (this.pendingTableResets.length > 1) {
      giWorldSdfCompactTableResets(
        this.pendingTableResets,
        GI_WORLD_SDF_TABLE_SLOTS,
        this.resetSlots,
        GI_WORLD_SDF_FAR_TABLE_SLOTS
      );
    }
    const patchBatch = this.pendingTableResets.length > 0 ? this.pendingTableResets.splice(0) : null;
    const hasCompose = this.backlog.length > 0;
    // When only Volumetric Fog consumes World SDF (`coarseAndFarOnly`), skip Plane-2 fine `localInstances`
    // rebuilds (Fog reads coarse/far tables only and never touches `fineTable` local OBB instances).
    const needsLocalRefresh =
      !coarseAndFarOnly &&
      (!this.localInstancesInitialized ||
        hasDynamicInstances ||
        originChanged ||
        patchBatch !== null);
    if (!hasCompose && patchBatch === null && !needsLocalRefresh) {
      if (this.tilesComposed > 0) this.initialComposeDone = true;
      this.publishQualifiedTrace(command,generation.serial);
      return;
    }

    const ownPass = sharedPass === undefined;
    const pass = sharedPass ?? command.beginComputePass({ label: "GI world SDF compose" }, 317);

    // Card F5: refresh Plane-2 dynamic + near-field < 10 cm thin OBB/mip0 instance table on GPU (0 CPU readback).
    if (needsLocalRefresh) {
      const candidatesLocal = generation.query.topLevelCandidates;
      const instCount = Math.min(generation.source.count, GI_SCENE_INSTANCE_LIMIT);
      this.localBuildScratchF32[0] = cameraWorld[0];
      this.localBuildScratchF32[1] = cameraWorld[1];
      this.localBuildScratchF32[2] = cameraWorld[2];
      this.localBuildScratchF32[3] = GI_WORLD_LOCAL_THIN_NEAR_RADIUS_M;
      this.localBuildScratchU32[4] = instCount >>> 0;
      this.localBuildScratchU32[5] = GI_WORLD_LOCAL_INST_MAX >>> 0;
      this.localBuildScratchU32[6] = GI_WORLD_LOCAL_INST_THIN_SOFT_CAP >>> 0;
      this.localBuildScratchU32[7] = 0;
      this.device.queue.writeBuffer(this.localBuildUniform, 0, this.localBuildScratchBuf);

      const clearLocalGroup = this.bindGroups.create(this.device, {
        layout: this.clearLocalInstancesPipeline.getBindGroupLayout(0),
        entries: [{ binding: 5, resource: { buffer: this.fineTable } }],
      });
      pass.setPipeline(this.clearLocalInstancesPipeline);
      pass.setBindGroup(0, clearLocalGroup);
      pass.dispatchWorkgroups(1);

      if (instCount > 0) {
        const buildLocalGroup = this.bindGroups.create(this.device, {
          layout: this.buildLocalInstancesPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: this.localBuildUniform } },
            { binding: 1, resource: { buffer: this.directory.directory } },
            { binding: 2, resource: { buffer: candidatesLocal.instances } },
            { binding: 3, resource: { buffer: candidatesLocal.transforms } },
            { binding: 4, resource: { buffer: this.dynamicMaskBuffer } },
            { binding: 5, resource: { buffer: this.fineTable } },
          ],
        });
        pass.setPipeline(this.buildLocalInstancesPipeline);
        pass.setBindGroup(0, buildLocalGroup);
        pass.dispatchWorkgroups(Math.ceil(instCount / 64));
      }
      this.localInstancesInitialized = true;
    }

    // GPU-owned page table prologue: mark scrolled-in / invalidated slots UNKNOWN without clobbering
    // GPU-written EMPTY sentinels on untouched slots.
    if (patchBatch !== null) {
      const count = Math.min(patchBatch.length, TOTAL_TABLE_SLOTS);
      const patchData = new Uint32Array(count);
      for (let i = 0; i < count; i++) patchData[i] = patchBatch[i]!;
      this.device.queue.writeBuffer(this.patchSlotsBuffer, 0, patchData);
      this.patchCountScratch[0] = count;
      this.device.queue.writeBuffer(this.patchCountUniform, 0, this.patchCountScratch);
      const patchGroup = this.bindGroups.create(this.device, {
        layout: this.tablePatchPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.patchSlotsBuffer } },
          { binding: 1, resource: { buffer: this.patchCountUniform } },
          { binding: 2, resource: { buffer: this.fineTable } },
          { binding: 3, resource: { buffer: this.coarseTable } },
        ],
      });
      pass.setPipeline(this.tablePatchPipeline);
      pass.setBindGroup(0, patchGroup);
      pass.dispatchWorkgroups(Math.ceil(count / 64));
    }

    if (!hasCompose) {
      if (ownPass) pass.end();
      if (this.tilesComposed > 0) this.initialComposeDone = true;
      this.publishQualifiedTrace(command,generation.serial);
      command.observeSubmission({
        submitted: () => {},
        aborted: () => {
          if (this.stopped) return;
          if(needsLocalRefresh)this.localInstancesInitialized=false;
          if (patchBatch !== null) this.pendingTableResets.unshift(...patchBatch);
        },
        failed: () => {if(needsLocalRefresh)this.localInstancesInitialized=false;},
      });
      return;
    }

    // Full B_COMPOSE (512) during initial cold-start streaming AND on large camera cuts/teleports
    // (> 2,048 queued tiles, e.g. hall -> floor pose jump scrolling >12k pages) so SDF drains in ~30 frames;
    // in steady-state walking/panning (<= 1,058 pages/scroll), throttle to 64 fine / 48 coarse.
    const backlogLen = this.backlog.length;
    const hasFinePending = this.backlog.some((item) => item.level === 0);
    const dynamicCap =
      !this.initialComposeDone || backlogLen > 2048
        ? GI_WORLD_SDF_B_COMPOSE
        : hasFinePending
          ? 64
          : 48;
    const composeBudget =
      this.initialComposeDone && !captureAmortizationOff("gi.world-sdf-compose-throttle")
        ? Math.min(GI_WORLD_SDF_B_COMPOSE, dynamicCap)
        : GI_WORLD_SDF_B_COMPOSE;
    const batch = this.backlog.splice(0, composeBudget);
    for (let at = 0; at < batch.length; at++) {
      const request = batch[at]!;
      const slot = giWorldSdfRingSlot(request.coord, LEVEL_DIMS[request.level]);
      this.setLocalMirrorEntry(request.level, slot, slot);
      const base = at * GI_WORLD_SDF_REQUEST_WORDS;
      this.requestsScratch[base] = request.coord[0] | 0;
      this.requestsScratch[base + 1] = request.coord[1] | 0;
      this.requestsScratch[base + 2] = request.coord[2] | 0;
      this.requestsScratch[base + 3] = request.level;
      this.requestsScratch[base + 4] = slot;
      this.requestsScratch[base + 5] = 0;
      this.requestsScratch[base + 6] = 0;
      this.requestsScratch[base + 7] = 0;
    }
    this.device.queue.writeBuffer(
      this.requests,
      0,
      this.requestsScratch.buffer,
      0,
      batch.length * GI_WORLD_SDF_REQUEST_WORDS * 4
    );

    const candidates = generation.query.topLevelCandidates;
    const group = this.bindGroups.create(this.device, {
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.requests } },
        { binding: 1, resource: { buffer: this.directory.directory } },
        { binding: 2, resource: { buffer: this.directory.blob } },
        { binding: 4, resource: { buffer: candidates.top } },
        { binding: 5, resource: { buffer: candidates.limits } },
        { binding: 6, resource: { buffer: candidates.instances } },
        { binding: 7, resource: { buffer: candidates.transforms } },
        { binding: 8, resource: this.fineAtlasView },
        { binding: 9, resource: this.coarseAtlasView },
        { binding: 10, resource: { buffer: this.dynamicMaskBuffer } },
        { binding: 11, resource: { buffer: this.fineTable } },
        { binding: 12, resource: { buffer: this.coarseTable } },
      ],
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(batch.length);
    if (ownPass) pass.end();
    const previousInitialComposeDone = this.initialComposeDone;
    const previousFarWindowActive = this.farWindowActive;
    let farInBatch = 0;
    for (let at = 0; at < batch.length; at++) {
      if (batch[at]!.level === 2) {
        farInBatch++;
      }
    }
    this.tilesComposed += batch.length;
    this.farTilesComposed += farInBatch;
    if (this.backlog.length === 0) {
      this.initialComposeDone = true;
    }
    if (
      !this.farWindowActive &&
      this.farTilesComposed > 0 &&
      !this.backlog.some((item) => item.level === 2)
    ) {
      this.farWindowActive = true;
      this.writeWindowUniform();
    }
    this.publishQualifiedTrace(command,generation.serial);
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        if (this.stopped) {
          return;
        }
        if(needsLocalRefresh)this.localInstancesInitialized=false;
        for (const request of batch) {
          const slot = giWorldSdfRingSlot(request.coord, LEVEL_DIMS[request.level]);
          this.setLocalMirrorEntry(request.level, slot, GI_WORLD_SDF_PAGE_UNKNOWN);
        }
        if (patchBatch !== null) this.pendingTableResets.unshift(...patchBatch);
        this.backlog.unshift(...batch);
        this.backlogNeedsCompaction = true;
        this.tilesComposed -= batch.length;
        this.farTilesComposed -= farInBatch;
        this.initialComposeDone = previousInitialComposeDone;
        if (this.farWindowActive !== previousFarWindowActive) {
          this.farWindowActive = previousFarWindowActive;
          this.writeWindowUniform();
        }
      },
      failed: () => {if(needsLocalRefresh)this.localInstancesInitialized=false;},
    });
  }

  private unqueuedColdStartTiles(): number {
    if (this.stopped || this.currentInstanceOverflow || this.directory === null) {
      return 0;
    }
    if (this.diagnosticResetPending) {
      return TOTAL_TABLE_SLOTS;
    }
    return (
      (!this.coarseAndFarOnlyMode && this.previousOrigin[0] === null ? GI_WORLD_SDF_TABLE_SLOTS : 0) +
      (this.previousOrigin[1] === null ? GI_WORLD_SDF_TABLE_SLOTS : 0) +
      (this.previousOrigin[2] === null ? GI_WORLD_SDF_FAR_TABLE_SLOTS : 0)
    );
  }

  /** Pending World SDF tile compose backlog count (including cold-start tiles awaiting next `compose()` scroll-in). */
  get pendingBacklog(): number {
    return this.backlog.length + this.unqueuedColdStartTiles();
  }

  /** True once pipeline, asset directory, and live center-out SDF pages are resident (and not in overflow or reset). */
  get ready(): boolean {
    return (
      !this.stopped &&
      !this.currentInstanceOverflow &&
      !this.diagnosticResetPending &&
      this.pipeline !== null &&
      this.directory !== null &&
      this.directoryGeneration >= 0 &&
      (this.coarseAndFarOnlyMode || this.previousOrigin[0] !== null) &&
      this.previousOrigin[1] !== null &&
      this.previousOrigin[2] !== null &&
      this.tilesComposed > 0
    );
  }

  /** True only while initial cold-start (or full rebuild) SDF composition is still draining;
   * steady-state camera scroll edge bricks do not trigger global temporal history resets. */
  get initialStreaming(): boolean {
    return this.ready && !this.initialComposeDone && this.pendingBacklog > 0;
  }

  /** O(1) pending compose backlog count (used by GiRenderer without scanning page tables). */
  get backlogLength(): number {
    return this.pendingBacklog;
  }

  /** True whenever World SDF still has compose/directory/table work pending for `generation`. */
  hasPendingWork(generation: GiSceneGeneration): boolean {
    return (
      !this.ready ||
      this.pendingBacklog > 0 ||
      this.pendingTableResets.length > 0 ||
      this.directoryPending !== null ||
      this.directoryGeneration !== generation.serial
    );
  }

  get diagnostics() {
    // DIAGNOSTIC INSTRUMENT (G1 step 5): cpuMirrorComposed counts how many slots the CPU
    // mirror arrays (fineTableLocal/coarseTableLocal) hold a non-UNKNOWN value right now --
    // i.e., whether the `table[level][slot] = slot` write inside compose() actually takes
    // effect on the CPU side, independent of whether that value then makes it to the GPU
    // buffer via writeBuffer. Narrows a real-hardware anomaly (GPU readback showing an
    // all-zero table) to either the CPU-side update or the GPU write/readback path.
    let fineMirrorComposed = 0;
    let coarseMirrorComposed = 0;
    let farMirrorComposed = 0;
    for (let i = 0; i < GI_WORLD_SDF_TABLE_SLOTS; i++) {
      if (this.fineTableLocal[i] !== GI_WORLD_SDF_PAGE_UNKNOWN) fineMirrorComposed++;
      if (this.coarseTableLocal[i] !== GI_WORLD_SDF_PAGE_UNKNOWN) coarseMirrorComposed++;
    }
    for (let i = 0; i < GI_WORLD_SDF_FAR_TABLE_SLOTS; i++) {
      if (this.coarseTableLocal[GI_WORLD_SDF_TABLE_SLOTS + i] !== GI_WORLD_SDF_PAGE_UNKNOWN) {
        farMirrorComposed++;
      }
    }
    return Object.freeze({
      backlog: this.pendingBacklog,
      tilesComposed: this.tilesComposed,
      localTilesInvalidated: this.localTilesInvalidated,
      currentInstanceOverflow: this.currentInstanceOverflow,
      instanceOverflowGenerations: this.instanceOverflowGenerations,
      directoryRows: this.directory?.rows ?? 0,
      mip0FallbackRows: this.directory?.mip0FallbackRows ?? 0,
      compileError: this.compileError,
      fineMirrorComposed,
      coarseMirrorComposed,
      farMirrorComposed,
    });
  }

  async retire(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.directoryAbort?.abort();
    this.directory?.markRetired?.();
    for (const handle of this.handles) {
      this.accounting?.setRetired(handle, true);
    }
    if (this.pipelinePending !== null) {
      await this.pipelinePending.catch(() => undefined);
    }
    if (this.directoryPending !== null) {
      await this.directoryPending.catch(() => undefined);
    }
    if (this.pendingDirectoryDestroys.size > 0) {
      await Promise.all([...this.pendingDirectoryDestroys]);
    }
    await this.device.queue.onSubmittedWorkDone().catch(() => undefined);
    this.directory?.destroy();
    this.directory = null;
    this.bindGroups.clear();
    this.fineTable.destroy();
    this.coarseTable.destroy();
    this.windowUniform.destroy();
    this.requests.destroy();
    this.patchSlotsBuffer.destroy();
    this.patchCountUniform.destroy();
    this.dynamicMaskBuffer.destroy();
    this.dummySdfBlob.destroy();
    this.localBuildUniform.destroy();
    this.fineAtlas.destroy();
    this.coarseAtlas.destroy();
    for (const handle of this.handles) {
      this.accounting?.destroyed(handle);
    }
    this.handles.length = 0;
  }
}

export { GI_WORLD_SDF_K_COMPOSE, GI_WORLD_SDF_WORKGROUP };
