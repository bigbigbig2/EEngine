import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import {
  giWorldSdfComposeWgsl, GI_WORLD_SDF_ATLAS_GRID, GI_WORLD_SDF_B_COMPOSE, GI_WORLD_SDF_K_COMPOSE,
  GI_WORLD_SDF_PAGE_UNKNOWN, GI_WORLD_SDF_REQUEST_WORDS, GI_WORLD_SDF_TABLE_DIM,
  GI_WORLD_SDF_TABLE_SLOTS, GI_WORLD_SDF_TILE_BRIXELS, GI_WORLD_SDF_TILE_PACKED_X, GI_WORLD_SDF_WORKGROUP,
} from "../../shaders/gi/gi_world_sdf.js";
import { giBuildWorldSdfAssetDirectory, type GiWorldSdfAssetDirectory } from "./GiAssetDistance.js";
import { GI_SCENE_INSTANCE_LIMIT } from "../../shaders/gi/gi_scene_query.js";
import { GI_DYNAMIC_MASK_WORDS, GI_DIRTY_BOX_KIND_TRANSFORM, type GiDirtyBox } from "./GiDynamicClassifier.js";
import type { GiSceneGeneration } from "./GiSceneLease.js";

/** Page span (world metres spanned by one tile) per level: 7 sample intervals (the mesh
 * SDF brick span) times that level's voxel size. */
const VOXEL_SIZE: readonly [number, number] = [Math.fround(0.1), Math.fround(0.4)];
const TILE_SPAN = 7;
const PAGE_SPAN: readonly [number, number] = [Math.fround(VOXEL_SIZE[0] * TILE_SPAN), Math.fround(VOXEL_SIZE[1] * TILE_SPAN)];

export type GiWorldSdfPageCoord = readonly [number, number, number];
type GiWorldSdfRequest = { readonly coord: GiWorldSdfPageCoord; readonly level: 0 | 1 };

function giWorldSdfContains(coord: GiWorldSdfPageCoord, origin: GiWorldSdfPageCoord, dim: number): boolean {
  const half = Math.floor(dim / 2);
  const offsetX = coord[0] - origin[0] + half;
  const offsetY = coord[1] - origin[1] + half;
  const offsetZ = coord[2] - origin[2] + half;
  return offsetX >= 0 && offsetX < dim && offsetY >= 0 && offsetY < dim && offsetZ >= 0 && offsetZ < dim;
}

/** Integer page coordinate containing `worldPosition` for `level`'s page span. Exported
 * for the scroll-request unit tests. */
export function giWorldSdfPageCoord(worldPosition: readonly [number, number, number], level: 0 | 1): GiWorldSdfPageCoord {
  const span = PAGE_SPAN[level];
  return [Math.floor(worldPosition[0] / span), Math.floor(worldPosition[1] / span), Math.floor(worldPosition[2] / span)];
}

/**
 * Hysteresis-stabilised ring-window origin (Schmitt deadband): once an origin is established,
 * an axis only scrolls when the camera moves more than `(hysteresisPages + 0.5) * pageSpan`
 * away from the current origin page's centre. Eliminates boundary chatter during small camera
 * orbits/wobbles while preserving ample fine/coarse SDF radius in every direction.
 */
export function giWorldSdfStableOrigin(
  previous: GiWorldSdfPageCoord | null,
  worldPosition: readonly [number, number, number],
  level: 0 | 1,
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
 * `dim`^3 window centred at `next` but were NOT inside the window centred at `previous`
 * (same `dim`). `previous === null` (cold start / lease regeneration) means "everything in
 * `next`'s window is new". Exported standalone so it can be unit-tested without a device.
 */
export function giWorldSdfScrollRequests(previous: GiWorldSdfPageCoord | null, next: GiWorldSdfPageCoord,
  dim: number, forward?: readonly [number, number, number]): GiWorldSdfPageCoord[] {
  const half = Math.floor(dim / 2);
  const requests: GiWorldSdfPageCoord[] = [];
  const prevX = previous !== null ? previous[0] - half : 0;
  const prevY = previous !== null ? previous[1] - half : 0;
  const prevZ = previous !== null ? previous[2] - half : 0;
  for (let dz = -half; dz <= dim - 1 - half; dz++) {
    const cz = next[2] + dz;
    const zIn = previous !== null && cz >= prevZ && cz < prevZ + dim;
    for (let dy = -half; dy <= dim - 1 - half; dy++) {
      const cy = next[1] + dy;
      const yzIn = zIn && cy >= prevY && cy < prevY + dim;
      for (let dx = -half; dx <= dim - 1 - half; dx++) {
        const cx = next[0] + dx;
        if (yzIn && cx >= prevX && cx < prevX + dim) continue;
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
    return dx * fx + dy * fy + dz * fz > 0 ? d2 * 0.25 : d2;
  };
  requests.sort((a, b) => score(a) - score(b));
  return requests;
}

/** Toroidal ring-table slot for a page coordinate (Euclidean mod, always in [0, dim)). */
export function giWorldSdfRingSlot(coord: GiWorldSdfPageCoord, dim: number): number {
  const wrap = (v: number) => ((v % dim) + dim) % dim;
  return (wrap(coord[2]) * dim + wrap(coord[1])) * dim + wrap(coord[0]);
}

/** Retain the highest-priority request per live slot, separately for each level. */
export function giWorldSdfCompactRequests(
  pending: GiWorldSdfRequest[],
  origins: readonly [GiWorldSdfPageCoord | null, GiWorldSdfPageCoord | null],
  dim: number,
  seen: Uint8Array
): void {
  seen.fill(0);
  const slots = dim ** 3;
  let count = 0;
  for (const request of pending) {
    const origin = origins[request.level];
    if (origin === null || !giWorldSdfContains(request.coord, origin, dim)) {
      continue;
    }
    const key = request.level * slots + giWorldSdfRingSlot(request.coord, dim);
    if (seen[key] === 0) {
      seen[key] = 1;
      pending[count++] = request;
    }
  }
  pending.length = count;
}

function atlasDimensions(slots: number): readonly [number, number, number] {
  const layer = GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_ATLAS_GRID;
  const depth = Math.ceil(slots / layer);
  return [GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_TILE_PACKED_X, GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_TILE_BRIXELS,
    depth * GI_WORLD_SDF_TILE_BRIXELS];
}

interface Pipelines {
  readonly compose: GPUComputePipeline;
}
const pipelines = new WeakMap<GPUDevice, Promise<Pipelines>>();

async function compile(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<Pipelines> {
  let pending = pipelines.get(device);
  if (pending === undefined) {
    const module = device.createShaderModule({ label: "GI world SDF compose", code: giWorldSdfComposeWgsl() });
    const compileQueue = PipelineCompilationQueue.forDevice(device);
    pending = compileQueue.run(() => device.createComputePipelineAsync({ label: "GI world SDF compose", layout: "auto",
      compute: { module, entryPoint: "gi_world_sdf_compose" } }), "GI/world SDF compose", priority).then((compose) => ({ compose }));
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
  private readonly windowUniform: GPUBuffer;
  private readonly requests: GPUBuffer;
  private readonly dynamicMaskBuffer: GPUBuffer;
  private readonly fineTableLocal: Uint32Array<ArrayBuffer>;
  private readonly coarseTableLocal: Uint32Array<ArrayBuffer>;
  private directory: GiWorldSdfAssetDirectory | null = null;
  private directoryGeneration = -1;
  private directoryKey = "";
  private directoryContentRevision = -1;
  private directoryPending: Promise<void> | null = null;
  private previousOrigin: readonly [GiWorldSdfPageCoord | null, GiWorldSdfPageCoord | null] = [null, null];
  private readonly backlog: GiWorldSdfRequest[] = [];
  private readonly backlogSlots = new Uint8Array(2 * GI_WORLD_SDF_TABLE_SLOTS);
  private backlogNeedsCompaction = false;
  private pipeline: GPUComputePipeline | null = null;
  private pipelinePending: Promise<void> | null = null;
  private initialComposeDone = false;
  private stopped = false;
  /** Set when a generation's true instance count exceeds `GI_SCENE_INSTANCE_LIMIT`: the
   * shared top-level index silently truncates past that point (GiSceneQuery.ts), so
   * composition refuses to trust it rather than silently building from a truncated
   * index (design §6.3 "G1 已知局限"). Composing resumes once the count drops back down. */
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
    const texture = (label: string): GPUTexture => {
      const [width, height, depth] = atlasDimensions(GI_WORLD_SDF_TABLE_SLOTS);
      // r32uint, not r8uint (real-hardware gap found by G1 step 3's gi-sdf-trace oracle;
      // see gi_world_sdf.ts's file header, simplification 3): r8uint cannot bind as a
      // writable storage texture in core WebGPU. 4x memory vs. the design's 8 MiB/level
      // estimate; only the low byte of each texel is meaningful.
      const value = device.createTexture({ label, size: [width, height, depth], format: "r32uint", dimension: "3d",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
      if (accounting !== undefined) {
        this.handles.push(accounting.created({ kind: "texture", category: "resident", owner: "GI/world SDF", label,
          bytes: width * height * depth * 4 }, value));
      }
      return value;
    };
    this.fineTable = device.createBuffer({ label: "GI world SDF fine page table", size: GI_WORLD_SDF_TABLE_SLOTS * 4, usage });
    this.coarseTable = device.createBuffer({ label: "GI world SDF coarse page table", size: GI_WORLD_SDF_TABLE_SLOTS * 4, usage });
    this.fineAtlas = texture("GI/world SDF fine atlas");
    this.coarseAtlas = texture("GI/world SDF coarse atlas");
    this.fineAtlasView = this.fineAtlas.createView();
    this.coarseAtlasView = this.coarseAtlas.createView();
    this.windowUniform = device.createBuffer({ label: "GI world SDF ring window", size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.windowUniform, 0, new Int32Array(8));
    this.requests = device.createBuffer({ label: "GI world SDF requests",
      size: GI_WORLD_SDF_B_COMPOSE * GI_WORLD_SDF_REQUEST_WORDS * 4, usage });
    this.dynamicMaskBuffer = device.createBuffer({ label: "GI world SDF dynamic mask",
      size: GI_DYNAMIC_MASK_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.dynamicMaskBuffer, 0, new Uint32Array(GI_DYNAMIC_MASK_WORDS));
    if (accounting !== undefined) {
      for (const buffer of [this.fineTable, this.coarseTable, this.windowUniform, this.requests, this.dynamicMaskBuffer]) {
        this.handles.push(accounting.created({ kind: "buffer", category: "resident", owner: "GI/world SDF",
          label: buffer.label, bytes: buffer.size }, buffer));
      }
    }
    this.fineTableLocal = new Uint32Array(GI_WORLD_SDF_TABLE_SLOTS).fill(GI_WORLD_SDF_PAGE_UNKNOWN);
    this.coarseTableLocal = new Uint32Array(GI_WORLD_SDF_TABLE_SLOTS).fill(GI_WORLD_SDF_PAGE_UNKNOWN);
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
    const owner = new GiWorldSdf(device, accounting);
    owner.pipelinePending = compile(device).then((pipelines) => {
      if (owner.stopped) return;
      owner.pipeline = pipelines.compose;
    }, (error) => {
      // DIAGNOSTIC INSTRUMENT (G1 step 5): previously `() => undefined` silently swallowed
      // a compose-pipeline compile failure, leaving `pipeline` null forever with zero trace
      // -- `compose()` always early-returns, so the entire SDF composition subsystem goes
      // silently inert while every CPU-side counter still looks "fine" (0, not an error
      // state). Surface the real reason while G1 step 5 diagnoses the Sponza hard gate.
      owner.compileError = String((error as { message?: string } | undefined)?.message ?? error);
    }).finally(() => { owner.pipelinePending = null; });
    return owner;
  }

  get byteLength(): number {
    return this.fineTable.size + this.coarseTable.size + this.windowUniform.size + this.requests.size +
      (this.directory?.bytes ?? 0);
  }

  /** Read-only page tables + atlases + active ring-window origins for an external tracer
   * (G1 step 3's GiWorldTrace; GiSurfaceCache; the `gi-sdf-trace` oracle). */
  get tracingResources(): { readonly fineTable: GPUBuffer; readonly coarseTable: GPUBuffer;
    readonly fineAtlas: GPUTexture; readonly coarseAtlas: GPUTexture; readonly window: GPUBuffer } {
    return { fineTable: this.fineTable, coarseTable: this.coarseTable, fineAtlas: this.fineAtlas,
      coarseAtlas: this.coarseAtlas, window: this.windowUniform };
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

  /**
   * G3a local SDF invalidation: marks every fine/coarse page overlapping any transform/visibility
   * dirty box (expanded by 1 brick band width) as UNKNOWN (anchor A3) and prepends them to the
   * front of `backlog` for priority re-composition without clearing unaffected tiles.
   */
  invalidateBoxes(boxes: readonly GiDirtyBox[]): number {
    if (this.stopped || boxes.length === 0) return 0;
    const half = Math.floor(GI_WORLD_SDF_TABLE_DIM / 2);
    const priority: GiWorldSdfRequest[] = [];
    const seen = new Set<string>();
    const tables = [this.fineTableLocal, this.coarseTableLocal] as const;
    let invalidated = 0;

    for (const box of boxes) {
      if (box.kind !== GI_DIRTY_BOX_KIND_TRANSFORM) continue;
      for (const level of [0, 1] as const) {
        const origin = this.previousOrigin[level];
        if (origin === null) continue;
        const span = PAGE_SPAN[level];
        const band = VOXEL_SIZE[level] * 4;
        const p0x = Math.max(origin[0] - half, Math.floor((box.min[0] - band) / span));
        const p1x = Math.min(origin[0] + (GI_WORLD_SDF_TABLE_DIM - 1 - half), Math.floor((box.max[0] + band) / span));
        const p0y = Math.max(origin[1] - half, Math.floor((box.min[1] - band) / span));
        const p1y = Math.min(origin[1] + (GI_WORLD_SDF_TABLE_DIM - 1 - half), Math.floor((box.max[1] + band) / span));
        const p0z = Math.max(origin[2] - half, Math.floor((box.min[2] - band) / span));
        const p1z = Math.min(origin[2] + (GI_WORLD_SDF_TABLE_DIM - 1 - half), Math.floor((box.max[2] + band) / span));
        for (let pz = p0z; pz <= p1z; pz++) {
          for (let py = p0y; py <= p1y; py++) {
            for (let px = p0x; px <= p1x; px++) {
              const key = `${level}:${px},${py},${pz}`;
              if (seen.has(key)) continue;
              seen.add(key);
              const slot = giWorldSdfRingSlot([px, py, pz], GI_WORLD_SDF_TABLE_DIM);
              tables[level][slot] = GI_WORLD_SDF_PAGE_UNKNOWN;
              priority.push({ coord: [px, py, pz], level });
              invalidated++;
            }
          }
        }
      }
    }
    if (invalidated > 0) {
      this.device.queue.writeBuffer(this.fineTable, 0, this.fineTableLocal);
      this.device.queue.writeBuffer(this.coarseTable, 0, this.coarseTableLocal);
      this.backlog.unshift(...priority);
      this.backlogNeedsCompaction = true;
      this.localTilesInvalidated += invalidated;
    }
    return invalidated;
  }

  compose(command: GPUCommandContext, generation: GiSceneGeneration,
    products: readonly VirtualGeometryResidency[],
    cameraWorld: readonly [number, number, number],
    cameraForward?: readonly [number, number, number]): void {
    if (this.stopped) return;
    if (generation.source.count > GI_SCENE_INSTANCE_LIMIT) {
      // The shared top-level index (GiSceneQuery.ts) silently caps its leaf count at
      // GI_SCENE_INSTANCE_LIMIT; composing from it here would silently drop instances
      // from the world SDF. Refuse loudly instead (design §6.3 "G1 已知局限").
      this.instanceOverflowGenerations++;
      return;
    }
    // Fixes the G1 step 2 known gap: gi_top is only actually built as a side effect of a
    // ray batch through GiSceneQuery.encode(). Nothing calls encode() yet (G2/G3 are not
    // wired), so without this the compose kernel's candidate gather always read a
    // zero-initialised gi_top and found no candidates. Idempotent — a no-op once built.
    generation.query.ensureTopLevelBuilt(command);
    if (this.directoryGeneration !== generation.serial && this.directoryPending === null) {
      // Pairing simplification (flagged, not verified against reordering): GiSceneGeneration
      // does not expose which VirtualGeometryResidency each retained lease came from, so this
      // zips the current frame's `products` with `generation.leases` by index — the same
      // order GiSceneLease.tryBuild() itself built `leases` in, from whatever `products` list
      // was current when that generation's window was opened. A length mismatch (the
      // products list changed shape since) skips the rebuild this frame rather than guess.
      if (products.length === generation.leases.length) {
        const nextKeyParts: string[] = [];
        for (const lease of generation.leases) {
          let activeMask = "";
          for (const [local, demand] of lease.cut.assets.entries()) {
            if (demand.active && demand.domain === null) {
              activeMask += `${local},`;
            }
          }
          nextKeyParts.push(`${lease.productTableSlot}:${lease.productGeneration}:${lease.assetReferenceBegin}:[${activeMask}]`);
        }
        const nextKey = nextKeyParts.join("|");
        const nextRevision = generation.source.currentContentRevision;
        if (this.directory !== null && this.directoryKey === nextKey) {
          this.directoryGeneration = generation.serial;
          if (this.directoryContentRevision !== nextRevision) {
            this.directoryContentRevision = nextRevision;
            this.backlog.length = 0;
            this.initialComposeDone = false;
            this.fineTableLocal.fill(GI_WORLD_SDF_PAGE_UNKNOWN);
            this.coarseTableLocal.fill(GI_WORLD_SDF_PAGE_UNKNOWN);
            this.device.queue.writeBuffer(this.fineTable, 0, this.fineTableLocal);
            this.device.queue.writeBuffer(this.coarseTable, 0, this.coarseTableLocal);
            this.device.queue.writeBuffer(this.windowUniform, 0, new Int32Array(8));
            this.previousOrigin = [null, null];
          }
        } else {
          const paired = products.map((product, index) => ({ product, lease: generation.leases[index]! }));
          const builtSerial = generation.serial;
          const maxDirectoryBytes = Math.min(
            96 * 1024 * 1024,
            Math.floor(this.device.limits.maxStorageBufferBindingSize * 0.75)
          );
          this.directoryPending = giBuildWorldSdfAssetDirectory(this.device, paired, maxDirectoryBytes, undefined, this.accounting).then((directory) => {
            if (this.stopped) { directory.destroy(); return; }
            this.directory?.destroy();
            this.directory = directory;
            this.directoryGeneration = builtSerial;
            this.directoryKey = nextKey;
            this.directoryContentRevision = nextRevision;
            // A new generation's geometry may differ from what the ring tables already hold:
            // clear stale backlog/tables and force a full re-request of both windows next frame
            // (conservative, matches G1's "G1 已知局限": any content change clears).
            this.backlog.length = 0;
            this.initialComposeDone = false;
            this.fineTableLocal.fill(GI_WORLD_SDF_PAGE_UNKNOWN);
            this.coarseTableLocal.fill(GI_WORLD_SDF_PAGE_UNKNOWN);
            this.device.queue.writeBuffer(this.fineTable, 0, this.fineTableLocal);
            this.device.queue.writeBuffer(this.coarseTable, 0, this.coarseTableLocal);
            this.device.queue.writeBuffer(this.windowUniform, 0, new Int32Array(8));
            this.previousOrigin = [null, null];
          }, () => undefined).finally(() => { this.directoryPending = null; });
        }
      }
    }
    if (this.directory === null || this.pipeline === null) return;

    let originChanged = false;
    let fineTableDirty = false;
    let coarseTableDirty = false;
    const fineNew: GiWorldSdfRequest[] = [];
    const coarseNew: GiWorldSdfRequest[] = [];
    for (let level = 0 as 0 | 1; level < 2; level++) {
      const previous = this.previousOrigin[level];
      const origin = giWorldSdfStableOrigin(previous, cameraWorld, level);
      if (previous === null || previous[0] !== origin[0] || previous[1] !== origin[1] || previous[2] !== origin[2]) {
        const target = level === 0 ? fineNew : coarseNew;
        const localTable = level === 0 ? this.fineTableLocal : this.coarseTableLocal;
        for (const coord of giWorldSdfScrollRequests(previous, origin, GI_WORLD_SDF_TABLE_DIM, cameraForward)) {
          // Immediately clear wrapped ring slots to UNKNOWN so newly scrolled-in pages still
          // queued in backlog never alias onto stale SDF geometry on the opposite window edge.
          localTable[giWorldSdfRingSlot(coord, GI_WORLD_SDF_TABLE_DIM)] = GI_WORLD_SDF_PAGE_UNKNOWN;
          target.push({ coord, level });
        }
        this.previousOrigin = level === 0 ? [origin, this.previousOrigin[1]] : [this.previousOrigin[0], origin];
        originChanged = true;
        if (level === 0) fineTableDirty = true;
        else coarseTableDirty = true;
      }
    }
    if (fineNew.length > 0 || coarseNew.length > 0) {
      const interleaved: GiWorldSdfRequest[] = [];
      const maxLen = Math.max(fineNew.length, coarseNew.length);
      for (let i = 0; i < maxLen; i++) {
        if (i < fineNew.length) interleaved.push(fineNew[i]!);
        if (i < coarseNew.length) interleaved.push(coarseNew[i]!);
      }
      this.backlog.unshift(...interleaved);
    }
    if (originChanged) {
      const fineOrigin = this.previousOrigin[0];
      const coarseOrigin = this.previousOrigin[1];
      this.device.queue.writeBuffer(this.windowUniform, 0, new Int32Array([
        fineOrigin?.[0] ?? 0, fineOrigin?.[1] ?? 0, fineOrigin?.[2] ?? 0, fineOrigin !== null ? 1 : 0,
        coarseOrigin?.[0] ?? 0, coarseOrigin?.[1] ?? 0, coarseOrigin?.[2] ?? 0, coarseOrigin !== null ? 1 : 0,
      ]));
    }
    if (originChanged || this.backlogNeedsCompaction) {
      giWorldSdfCompactRequests(this.backlog, this.previousOrigin, GI_WORLD_SDF_TABLE_DIM, this.backlogSlots);
      this.backlogNeedsCompaction = false;
    }
    if (this.backlog.length === 0) {
      if (fineTableDirty) this.device.queue.writeBuffer(this.fineTable, 0, this.fineTableLocal);
      if (coarseTableDirty) this.device.queue.writeBuffer(this.coarseTable, 0, this.coarseTableLocal);
      if (this.tilesComposed > 0) this.initialComposeDone = true;
      return;
    }

    // Full B_COMPOSE (512) during initial cold-start streaming for fast startup (~0.14 s);
    // during steady-state walking scroll, cap at 96 fine / 64 coarse tiles per frame (~0.3 ms)
    // so forward-prioritised fine pages still land in 1-2 frames without 1+ ms motion spikes.
    const hasFinePending = this.backlog.some((item) => item.level === 0);
    const steadyCap = hasFinePending ? 96 : 64;
    const composeBudget = this.initialComposeDone ? Math.min(GI_WORLD_SDF_B_COMPOSE, steadyCap) : GI_WORLD_SDF_B_COMPOSE;
    const batch = this.backlog.splice(0, composeBudget);
    const words = new Uint32Array(batch.length * GI_WORLD_SDF_REQUEST_WORDS);
    const table = [this.fineTableLocal, this.coarseTableLocal] as const;
    for (const [at, request] of batch.entries()) {
      const slot = giWorldSdfRingSlot(request.coord, GI_WORLD_SDF_TABLE_DIM);
      table[request.level][slot] = slot; // 1:1 page-table-slot <-> atlas-tile-slot (file header, simplification 1)
      if (request.level === 0) fineTableDirty = true;
      else coarseTableDirty = true;
      words.set([request.coord[0], request.coord[1], request.coord[2], request.level, slot, 0, 0, 0],
        at * GI_WORLD_SDF_REQUEST_WORDS);
    }
    this.device.queue.writeBuffer(this.requests, 0, words);
    if (fineTableDirty) this.device.queue.writeBuffer(this.fineTable, 0, this.fineTableLocal);
    if (coarseTableDirty) this.device.queue.writeBuffer(this.coarseTable, 0, this.coarseTableLocal);

    const candidates = generation.query.topLevelCandidates;
    const group = this.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.requests, size: Math.max(16, words.byteLength) } },
        { binding: 1, resource: { buffer: this.directory.directory } },
        { binding: 2, resource: { buffer: this.directory.index } },
        { binding: 3, resource: { buffer: this.directory.pages } },
        { binding: 4, resource: { buffer: candidates.top } },
        { binding: 5, resource: { buffer: candidates.limits } },
        { binding: 6, resource: { buffer: candidates.instances } },
        { binding: 7, resource: { buffer: candidates.transforms } },
        { binding: 8, resource: this.fineAtlasView },
        { binding: 9, resource: this.coarseAtlasView },
        { binding: 10, resource: { buffer: this.dynamicMaskBuffer } },
      ],
    });
    const pass = command.beginComputePass({ label: "GI world SDF compose" }, 317);
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(batch.length);
    pass.end();
    const previousInitialComposeDone = this.initialComposeDone;
    this.tilesComposed += batch.length;
    if (this.backlog.length === 0) this.initialComposeDone = true;
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        if (this.stopped) {
          return;
        }
        for (const request of batch) {
          table[request.level][giWorldSdfRingSlot(request.coord, GI_WORLD_SDF_TABLE_DIM)] = GI_WORLD_SDF_PAGE_UNKNOWN;
        }
        this.device.queue.writeBuffer(this.fineTable, 0, this.fineTableLocal);
        this.device.queue.writeBuffer(this.coarseTable, 0, this.coarseTableLocal);
        this.backlog.unshift(...batch);
        this.backlogNeedsCompaction = true;
        this.tilesComposed -= batch.length;
        this.initialComposeDone = previousInitialComposeDone;
      },
      failed: () => {},
    });
  }

  /** True once pipeline, asset directory, and initial center-out SDF pages are live. */
  get ready(): boolean {
    return !this.stopped && this.pipeline !== null && this.directory !== null && this.tilesComposed > 0;
  }

  /** True only while initial cold-start (or full rebuild) SDF composition is still draining;
   * steady-state camera scroll edge bricks do not trigger global temporal history resets. */
  get initialStreaming(): boolean {
    return this.ready && !this.initialComposeDone && this.backlog.length > 0;
  }

  /** O(1) pending compose backlog count (used by GiRenderer without scanning page tables). */
  get backlogLength(): number {
    return this.backlog.length;
  }

  get diagnostics() {
    // DIAGNOSTIC INSTRUMENT (G1 step 5): cpuMirrorComposed counts how many slots the CPU
    // mirror arrays (fineTableLocal/coarseTableLocal) hold a non-UNKNOWN value right now --
    // i.e., whether the `table[level][slot] = slot` write inside compose() actually takes
    // effect on the CPU side, independent of whether that value then makes it to the GPU
    // buffer via writeBuffer. Narrows a real-hardware anomaly (GPU readback showing an
    // all-zero table) to either the CPU-side update or the GPU write/readback path.
    let fineMirrorComposed = 0, coarseMirrorComposed = 0;
    for (let i = 0; i < this.fineTableLocal.length; i++) if (this.fineTableLocal[i] !== GI_WORLD_SDF_PAGE_UNKNOWN) fineMirrorComposed++;
    for (let i = 0; i < this.coarseTableLocal.length; i++) if (this.coarseTableLocal[i] !== GI_WORLD_SDF_PAGE_UNKNOWN) coarseMirrorComposed++;
    return Object.freeze({
      backlog: this.backlog.length,
      tilesComposed: this.tilesComposed,
      localTilesInvalidated: this.localTilesInvalidated,
      instanceOverflowGenerations: this.instanceOverflowGenerations,
      directoryRows: this.directory?.rows ?? 0,
      mip0FallbackRows: this.directory?.mip0FallbackRows ?? 0,
      compileError: this.compileError,
      fineMirrorComposed,
      coarseMirrorComposed,
    });
  }

  async retire(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pipelinePending !== null) await this.pipelinePending.catch(() => undefined);
    if (this.directoryPending !== null) await this.directoryPending.catch(() => undefined);
    this.directory?.destroy();
    this.fineTable.destroy();
    this.coarseTable.destroy();
    this.windowUniform.destroy();
    this.requests.destroy();
    this.dynamicMaskBuffer.destroy();
    this.fineAtlas.destroy();
    this.coarseAtlas.destroy();
    for (const handle of this.handles) {
      this.accounting?.destroyed(handle);
    }
    this.handles.length = 0;
  }
}

export { GI_WORLD_SDF_K_COMPOSE, GI_WORLD_SDF_WORKGROUP };
