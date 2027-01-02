import { imagePlaneConstant } from "../assets/ImageTextureProduct.js";
import { captureAmortizationOff } from "../devtools/CaptureOverrides.js";
import type { ImageTextureSource } from "../assets/ImageTextureSource.js";
import type { ImageTextureLease } from "../assets/codec/ImageTexturePreparation.js";
import type { ImagePagePlan } from "../assets/ImageTexturePages.js";
import {
  imageGpuFormat,
  type ImageEncodeRegion,
  type ImageRecordCommand,
  type ImageTextureTranscoder,
  type MicroNtcTileEncodeRequest,
  type OprcProceduralTileEncodeRequest
} from "./ImageTextureTranscoder.js";
import { unpackMicroNtcTilePayload } from "../assets/codec/MicroNtcGuidedBc.js";
import { unpackOprcTilePayload } from "../assets/oprc/OprcProceduralBc.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "./GraphicsContext.js";
import {
  MeshletRangeAllocator,
  type MeshletRangeAllocation,
  INVALID_MESHLET_ALLOCATION,
} from "./MeshletRangeAllocator.js";
import {
  virtualTextureSettings,
  virtualTextureBudgetSummary,
  VT_ATLAS_SIZE,
  VT_ATLAS_TILES,
  VT_TILE_SIZE,
  VT_PAGE_CAPACITY,
  VT_TABLE_WIDTH,
  VT_MISSING,
  VT_SLOT_MISSING,
  type VirtualTextureSettings,
  type VirtualTextureRoute,
  type VirtualTextureMipRoute,
} from "./VirtualTextureAbi.js";
import { VirtualTextureFeedback, type VirtualTextureObservation } from "./VirtualTextureFeedback.js";
import { textureBlockInfo, type ResourceHandle } from "./ResourceAccounting.js";
import { VirtualTextureAtlasPreview, type VirtualTextureAtlasInput } from "./VirtualTextureAtlasPreview.js";
import { predictVirtualTextureMotion, type VirtualTextureMotion } from "./VirtualTexturePrediction.js";

interface Pool {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly free: number[];
  readonly generations: Uint32Array;
  readonly owners: Map<number, Page>;
  readonly bytes: number;
  pinned: number;
}
interface SharedTableGroup {
  readonly allocation: MeshletRangeAllocation;
  readonly count: number;
  readonly members: (Source | null)[];
  readonly pagesByOffset: (Page | null)[][];
  /** True when all 3 planes belong to a material-exclusive 8-channel `ntc-guided-bc` asset (grouped LRU/admission). */
  readonly groupedNtc: boolean;
  /** Tail offsets already transcoded by the first bootstrapped member of a groupedNtc triple. */
  readonly bootstrappedOffsets: Set<number>;
  liveCount: number;
}

export interface VtTranscodeFrameBudget {
  readonly maxSuperTiles: number;
  readonly maxSuperTilePixels: number;
  readonly maxPages: number;
  readonly quietFrame: boolean;
}

/**
 * Card G.6a: Quiet-frame EMA marginal VT transcode budget scheduler.
 * Abolishes the legacy binary cliff (64-page cold-start spike vs 2-page-per-3-frame steady stall):
 * - Always guarantees `>= 2` pages/frame forward progress (never stalls 67% of frames).
 * - Scales smoothly up to `8` pages/frame on quiet legacy AVIF frames (or `24` pages/frame on
 *   single-kernel `ntc-guided-bc`) while bounding cold bootstrap spikes (no 64-page 10 ms cliff).
 * - Driven strictly by relative EMA headroom (`lastFrameMs <= 1.20 * emaFrameMs`), with zero fixed FPS ceiling.
 */
export function computeVtTranscodeFrameBudget(params: {
  readonly maxRemainingPages: number;
  readonly pendingDemand: number;
  readonly residentCount: number;
  readonly lastFrameMs: number;
  readonly emaFrameMs: number;
  readonly singleKernelNtc: boolean;
  readonly amortizationOff: boolean;
}): VtTranscodeFrameBudget {
  const remaining = Math.max(0, Math.floor(params.maxRemainingPages));
  if (remaining === 0 || params.pendingDemand <= 0) {
    return { maxSuperTiles: 0, maxSuperTilePixels: 0, maxPages: 0, quietFrame: true };
  }
  const ema = Math.max(0.25, Number.isFinite(params.emaFrameMs) ? params.emaFrameMs : 8);
  const last = Number.isFinite(params.lastFrameMs) && params.lastFrameMs > 0 ? params.lastFrameMs : ema;
  const quietFrame = last <= ema * 1.2;
  if (params.singleKernelNtc) {
    // Single-kernel FusedMicroNtcGuidedBc7Bc5CS (~0.008..0.017 ms/page): 24 new pages converge in <= 2..4 frames.
    const targetPages = params.amortizationOff ? 24 : quietFrame ? 12 : 6;
    const maxPages = Math.min(remaining, Math.max(3, targetPages));
    return {
      maxSuperTiles: Math.ceil(maxPages / 3),
      maxSuperTilePixels: maxPages * VT_TILE_SIZE * VT_TILE_SIZE,
      maxPages,
      quietFrame,
    };
  }
  if (params.amortizationOff) {
    // Bounded evaluation burst (16 pages / 4 super-tiles vs legacy 64-page 12 ms spike).
    const maxPages = Math.min(remaining, 16);
    return { maxSuperTiles: 4, maxSuperTilePixels: 1_200_000, maxPages, quietFrame };
  }
  const coldRamp = params.residentCount < 128;
  // Quiet frames complete up to one full 512x512 Super-Tile (16 pages, avoiding split-bitmap re-uploads)
  // without the legacy 64-page cold spike; busy frames guarantee >= 4 pages/frame progress (no 3-frame stall).
  const basePages = quietFrame ? 16 : 4;
  const maxPages = Math.min(remaining, Math.max(2, basePages));
  const maxSuperTiles = quietFrame ? (coldRamp ? 2 : 1) : 1;
  const maxSuperTilePixels = quietFrame ? (coldRamp ? 600_000 : 300_000) : 262_144;
  return { maxSuperTiles, maxSuperTilePixels, maxPages, quietFrame };
}
interface Source {
  readonly source: ImageTextureSource;
  readonly generation: number;
  readonly allocation: MeshletRangeAllocation;
  readonly group: SharedTableGroup | null;
  readonly channel: number;
  readonly pages: readonly Page[];
  readonly routes: ReadonlyMap<number, VirtualTextureRoute>;
  readonly cpuBytes: number;
  readonly abort: AbortController;
  live: boolean;
  bootstrap: Promise<void> | null;
  retirement: Promise<void> | null;
}
interface Batch {
  readonly view: number;
  readonly controller: AbortController;
  readonly pages: Page[];
  receiving: number;
  remaining: number;
  readonly speculative: boolean;
}
interface Page {
  readonly id: number;
  readonly channel: number;
  readonly localOffset: number;
  readonly group: SharedTableGroup | null;
  readonly plan: ImagePagePlan;
  readonly hasTail: boolean;
  readonly source: Source;
  readonly profile: number;
  readonly level: number;
  readonly x: number;
  readonly y: number;
  readonly pool: Pool;
  readonly pinned: boolean;
  readonly parents: number[];
  readonly parentLevels: (readonly Page[])[];
  readonly directChildren: Page[];
  tailPage: Page | null;
  refs: number;
  slot: number;
  generation: number;
  bootstrapSlot: number;
  bootstrapGeneration: number;
  lastUsed: number;
  evictedFrame: number;
  evictedView: number;
  primaryWantedFrame: number;
  queryWantedFrame: number;
  importantFrame: number;
  pending?: Batch;
  ready?: readonly ImageTextureLease[];
  attempts: number;
  reserved?: { slot: number; generation: number };
  everResident: boolean;
}
interface AtlasUpload {
  readonly page: Page;
  readonly slot: number;
  readonly lease: ImageTextureLease;
  readonly src: Uint8Array;
  readonly blockRows: number;
  readonly rowBytes: number;
}

function atlasPageBytes(format: GPUTextureFormat): number {
  const block = textureBlockInfo(format);
  if (!block) {
    throw new Error(`No VT allocation geometry for ${format}`);
  }
  return Math.ceil(VT_TILE_SIZE / block.width) * Math.ceil(VT_TILE_SIZE / block.height) * block.bytes;
}

function portableAtlas(format: GPUTextureFormat): boolean {
  return !format.startsWith("bc") && format !== "r8unorm";
}
interface Upload {
  readonly page: Page;
  readonly slot: number;
  generation: number;
  readonly victim?: Page;
  readonly lease: ImageTextureLease;
  readonly exact?: { readonly src: Uint8Array; readonly blockRows: number; readonly rowBytes: number };
}

/** Intel 714e144d (MIT), StreamingResourceBase::{SetMinMip,AddTileRef,
 * DecTileRef,ProcessFeedback,AbandonPendingLoads,QueuePendingTileEvictions}
 * and EvictionDelay::Rescue adapted to WebGPU's one queue and software atlas.
 * Desired references, pending loads, physical residency and delayed eviction
 * remain distinct. NPOT parents are exact normalized-coverage intersections.
 * Source and notices: tests/oracle/reference/vt/. No hardware sparse mappings. */
export class VirtualTextureResidency {
  private debugPreview: VirtualTextureAtlasPreview | null = null;
  private debugRequest: { source: number; layer: number } | null = null;
  private nextDebugPreviewAt = 0;
  private debugWanted: Set<Page> | null = null;
  private debugUsed: Set<Page> | null = null;
  private debugSettings: Readonly<{ source: number; borders: boolean }> = Object.freeze({
    source: VT_MISSING,
    borders: true,
  });
  get debugSelection() {
    return this.debugSettings;
  }
  setDebugSelection(source: number, borders: boolean): void {
    if (!Number.isInteger(source) || source < 0 || source > VT_MISSING)
      throw new RangeError("Invalid VT debug source");
    this.debugSettings = Object.freeze({ source, borders });
  }
  setDebugInspection(enabled: boolean): void {
    if (enabled && !this.stopped) {
      this.debugWanted ??= new Set();
      this.debugUsed ??= new Set();
      this.debugPreview ??= new VirtualTextureAtlasPreview(
        this.graphics.device,
        this.graphics.resource_accounting,
      );
    } else {
      this.debugWanted = null;
      this.debugUsed = null;
      this.debugRequest = null;
      this.nextDebugPreviewAt = 0;
      this.debugPreview?.destroy();
      this.debugPreview = null;
    }
  }
  requestDebugAtlas(source: number, layer: number): void {
    if (!Number.isInteger(layer) || layer < 0) throw new RangeError("Invalid VT atlas layer");
    if (this.debugPreview) this.debugRequest = { source, layer };
  }
  get debugAtlas() {
    return { image: this.debugPreview?.image ?? null, error: this.debugPreview?.error ?? null };
  }
  debugSnapshot(selected = this.debugSettings.source, level = 0) {
    const sources = [];
    for (const source of this.sources.values()) {
      if (!source.live) continue;
      for (const [profile, route] of source.routes) {
        const plane = source.source.directory.planes[profile]!;
        sources.push({
          base: route.mips[0]!.base,
          generation: source.generation,
          plane: profile,
          semantic: plane.semantic,
          width: source.source.directory.width,
          height: source.source.directory.height,
          mipCount: route.mips.length,
          tailFirst: route.tailFirst,
          format: route.atlas.format,
          layers: route.atlas.depthOrArrayLayers,
        });
      }
    }
    const selectedSource = sources.find((source) => source.base === selected) ?? sources[0] ?? null;
    const mip = selectedSource ? Math.min(Math.max(0, Math.floor(level)), selectedSource.mipCount - 1) : 0;
    const width = selectedSource ? Math.max(1, Math.floor(selectedSource.width / 2 ** mip)) : 1;
    const height = selectedSource ? Math.max(1, Math.floor(selectedSource.height / 2 ** mip)) : 1;
    const pages = [];
    if (selectedSource) {
      for (const source of this.sources.values()) {
        if (!source.live || source.generation !== selectedSource.generation) continue;
        const route = source.routes.get(selectedSource.plane)!;
        const actualLevel = Math.min(mip, route.tailFirst);
        for (const page of source.pages) {
          if (page.profile !== selectedSource.plane || page.level !== actualLevel) continue;
          pages.push({
            id: page.id,
            x: page.x,
            y: page.y,
            resident: page.slot !== VT_MISSING,
            pending: !!page.pending || !!page.ready || !!page.reserved,
            wanted: this.debugWanted?.has(page) ?? false,
            used: this.debugUsed?.has(page) ?? false,
            pinned: page.pinned,
            slot: page.slot === VT_MISSING ? null : page.slot,
          });
        }
      }
    }
    const pools = [...this.pools].map(([format, pool]) => ({
      format,
      capacity: pool.generations.length,
      resident: pool.owners.size,
      bytes: pool.bytes,
      layers: pool.texture.depthOrArrayLayers,
    }));
    return {
      frame: this.observedFrame,
      revision: this.residencyRevision,
      sources,
      selected: selectedSource,
      mip,
      columns: Math.ceil(width / 128),
      rows: Math.ceil(height / 128),
      pages,
      pools,
    };
  }
  readonly settings: VirtualTextureSettings;
  readonly table: GPUTexture;
  readonly tableView: GPUTextureView;
  readonly feedback: VirtualTextureFeedback<readonly (Page | undefined)[]>;
  readonly ready: Promise<void>;
  private readonly allocator = new MeshletRangeAllocator(VT_PAGE_CAPACITY, 8192);
  private readonly sources = new Map<ImageTextureSource, Source>();
  private readonly pools = new Map<GPUTextureFormat, Pool>();
  private readonly tableShadow = new Uint16Array(VT_PAGE_CAPACITY * 4);
  private snapshot: (Page | undefined)[] = [];
  private snapshotShared = false;
  private routeBytes = 0;
  private cpuBytes = 0;
  private readonly desired = new Set<Page>();
  private readonly admitted = new Set<Page>();
  private readonly resident = new Set<Page>();
  private readonly readyPages = new Set<Page>();
  private readonly batches = new Set<Batch>();
  private generation = 0;
  private stopped = false;
  private lastFrame = -1;
  private view = 0;
  private viewKey = "";
  private observedFrame = -1;
  private observedView = -1;
  private lastPublication = -1;
  private uploadedBytes = 0;
  private physicalCopyBytes = 0;
  private stagingBytes = 0;
  private stagingPeak = 0;
  private residencyRevision = 1;
  private evictions = 0;
  private reloads = 0;
  private rescued = 0;
  private limited = false;
  private limitedReleaseFrames = 0;
  private externalMemoryPressure = false;
  private failure: string | null = null;
  private feedbackBuffer: GPUBuffer;
  private encoded: GPUCommandContext | null = null;
  private readonly accounting: ResourceHandle[] = [];
  private lastDemand = { wanted: 0, used: 0, missing: 0, targetMip: [-1, -1], actualMip: [-1, -1] };
  private receiptBytes = 0;
  private pumpDirty = true;
  private unstartedLoads = false;
  private queryFeedback: VirtualTextureFeedback<readonly (Page | undefined)[]> | null = null;
  private queryFeedbackCommand: GPUCommandContext | null = null;
  private queryFeedbackBuffer: GPUBuffer | null = null;
  private queryObservedFrame = -1;
  private queryUsers = 0;
  private readonly primaryDemand = new Map<Page, number>();
  private readonly queryDemand = new Map<Page, number>();
  private readonly primaryWanted = new Set<Page>();
  private readonly queryWanted = new Set<Page>();
  private demandReconciliations = 0;
  private unchangedFeedbacks = 0;
  private readonly prediction = new Map<VirtualTextureMipRoute, VirtualTextureMotion>();
  private readonly predicted = new Set<Page>();
  private readonly prefetched = new Set<Page>();
  private predictionFrame = -1;
  private predictionTime = 0;
  private prefetchIssued = 0;
  private prefetchUseful = 0;
  private prefetchLate = 0;
  private prefetchUnused = 0;
  private prefetchBytes = 0;
  private prefetchReservedBytes = 0;
  private prefetchByteTokens = 256 * 1024;
  private prefetchPageTokens = 32;
  private prefetchBudgetAt = 0;
  private queryCursor = 0;
  private queryGrantEpoch = -1;
  private readonly queryGrants = new Set<Page>();
  private readonly lastQueryGrant = new Map<Page, number>();
  private readonly diagnosticDeviceEpoch: number;
  private mappingCandidate: { command: GPUCommandContext; generation: number } | null = null;
  private transcoder: ImageTextureTranscoder | null = null;
  private microNtcBatches = 0;
  private microNtcTiles = 0;
  private microNtcPages = 0;
  private emaFrameMs = 8;
  private lastFrameDurationMs = 8;
  private lastTranscodeTimestampMs = 0;
  private readonly linearPoolDemandHint = new Map<GPUTextureFormat, number>();
  private readonly poolDemandHint = new Map<GPUTextureFormat, { sources: number; totalPages: number }>();

  /** Optional host-reported frame time sample feeding Card G.6a quiet-frame EMA marginal VT scheduling. */
  recordFrameDurationMs(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const clamped = Math.min(250, Math.max(0.25, durationMs));
    this.lastFrameDurationMs = clamped;
    this.emaFrameMs = this.emaFrameMs * 0.9 + clamped * 0.1;
  }

  constructor(
    private readonly graphics: GraphicsContext,
    settings?: Partial<VirtualTextureSettings>,
  ) {
    this.diagnosticDeviceEpoch = graphics.instrumentation.runtime.deviceEpoch;
    this.settings = virtualTextureSettings(settings);
    const ceiling = graphics.vram_governor?.budgetBytes;
    if (ceiling != null && virtualTextureBudgetSummary(this.settings).totalBytes > ceiling) {
      throw new RangeError("VT configured workset exceeds the application resource ceiling");
    }
    const device = graphics.device;
    if (
      device.limits.maxTextureDimension2D < VT_ATLAS_SIZE ||
      device.limits.maxStorageBuffersPerShaderStage < 8 ||
      this.settings.metadataBytes < VT_PAGE_CAPACITY * 8
    ) {
      throw new RangeError("VT requires a 2304px atlas, 8 storage bindings and complete page metadata");
    }
    this.table = device.createTexture({
      label: "VT/integer page table",
      size: [VT_TABLE_WIDTH, VT_PAGE_CAPACITY / VT_TABLE_WIDTH, 1],
      format: "rgba16uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.tableView = this.table.createView({ dimension: "2d-array" });
    this.account(this.table, VT_PAGE_CAPACITY * 8);
    // New, unpublished object only. Later validity changes are encoder copies.
    for (let i = 0; i < VT_PAGE_CAPACITY; i++) {
      this.tableShadow[i * 4] = VT_SLOT_MISSING;
      this.tableShadow[i * 4 + 1] = VT_SLOT_MISSING;
      this.tableShadow[i * 4 + 2] = VT_SLOT_MISSING;
      this.tableShadow[i * 4 + 3] = 0;
    }
    device.queue.writeTexture(
      { texture: this.table },
      this.tableShadow,
      {
        bytesPerRow: VT_TABLE_WIDTH * 8,
        rowsPerImage: VT_PAGE_CAPACITY / VT_TABLE_WIDTH,
      },
      [VT_TABLE_WIDTH, VT_PAGE_CAPACITY / VT_TABLE_WIDTH, 1],
    );
    this.feedback = new VirtualTextureFeedback(
      device,
      (observation) => this.observe(observation),
      (error) => this.fail(error),
      graphics.resource_accounting,
      this.settings.screenPriority,
      true,
    );
    this.feedbackBuffer = this.feedback.disabled;
    this.ready = this.feedback.ready;
    void device.lost.then(() => this.destroy());
  }
  get sourceCount(): number {
    return this.sources.size;
  }
  private account(texture: GPUTexture, bytes: number): void {
    const handle = this.graphics.resource_accounting?.created(
      {
        kind: "texture",
        category: "resident",
        owner: "VirtualTextureResidency",
        bytes,
        label: texture.label,
      },
      texture,
    );
    if (handle) {
      this.accounting.push(handle);
    }
  }

  /** Cold source publication. Every profile has independent border identity;
   * the allocator provides contiguous mip domains without truncating IDs. */
  stage(source: ImageTextureSource, command: GPUCommandContext): ReadonlyMap<number, VirtualTextureRoute> {
    return this.stageInternal([source], command).get(source)!;
  }

  /** Stages up to 3 compatible single-plane virtual PBR sources into one shared
   * rgba16uint page-table row (.r/.g/.b), reducing Pass 1 textureLoad & feedback 3x. */
  stageGroup(
    sources: readonly ImageTextureSource[],
    command: GPUCommandContext,
  ): ReadonlyMap<ImageTextureSource, ReadonlyMap<number, VirtualTextureRoute>> {
    if (sources.length < 1 || sources.length > 3) {
      throw new RangeError("VT shared page-table group supports 1..3 sources");
    }
    return this.stageInternal(sources, command);
  }

  private stageInternal(
    sources: readonly ImageTextureSource[],
    command: GPUCommandContext,
  ): Map<ImageTextureSource, ReadonlyMap<number, VirtualTextureRoute>> {
    if (sources.length === 1) {
      const known = this.sources.get(sources[0]!);
      if (known) {
        if (!known.live) {
          throw new Error("VT source is still retiring after cancellation");
        }
        return new Map([[sources[0]!, known.routes]]);
      }
    } else {
      for (const s of sources) {
        if (this.sources.has(s)) {
          throw new Error("VT stageGroup requires fresh unstaged sources");
        }
      }
    }
    const shared = sources.length > 1;
    const refSource = sources[0]!;
    const perSourcePlans: Array<{
      source: ImageTextureSource;
      tails: Map<number, ReturnType<ImageTextureSource["pages"]["tail"]>>;
      count: number;
      routeBytes: number;
      cpuBytes: number;
    }> = [];
    let totalRouteBytes = 0;
    let totalCpuBytes = 0;
    for (const src of sources) {
      const profiles = src.directory.planes;
      const tails = new Map(
        profiles.flatMap((plane, index) =>
          plane.mode === "virtual" && !imagePlaneConstant(plane)
            ? [[index, src.pages.tail(index)] as const]
            : [],
        ),
      );
      if (shared) {
        if (
          tails.size !== 1 ||
          !tails.has(0) ||
          src.directory.width !== refSource.directory.width ||
          src.directory.height !== refSource.directory.height ||
          src.directory.mipCount !== refSource.directory.mipCount ||
          tails.get(0)!.first !== (perSourcePlans[0]?.tails.get(0)?.first ?? tails.get(0)!.first)
        ) {
          throw new RangeError("VT shared group members must have identical single-plane dimensions");
        }
      }
      let count = 0;
      let routeBytes = 0;
      let cpuBytes = 0;
      for (const [, tail] of tails) {
        routeBytes += 16;
        count++;
        cpuBytes += 320 + src.directory.mipCount * 128;
        for (let mip = 0; mip < tail.first; mip++) {
          const width = Math.max(1, Math.floor(src.directory.width / 2 ** mip));
          const height = Math.max(1, Math.floor(src.directory.height / 2 ** mip));
          const pages = Math.ceil(width / 128) * Math.ceil(height / 128);
          count += pages;
          cpuBytes += pages * (640 + 32 * (tail.first - mip));
        }
      }
      cpuBytes += routeBytes * 4;
      totalRouteBytes += routeBytes;
      totalCpuBytes += cpuBytes;
      perSourcePlans.push({ source: src, tails, count, routeBytes, cpuBytes });
    }
    const tableCount = perSourcePlans[0]!.count;
    if (
      this.stopped ||
      tableCount < 1 ||
      this.generation + sources.length >= 0xffffffff ||
      VT_PAGE_CAPACITY * 8 + this.routeBytes + totalRouteBytes > this.settings.metadataBytes ||
      this.cpuBytes + totalCpuBytes > 128 * 1024 ** 2
    ) {
      throw new RangeError("VT source/metadata identity capacity exceeded");
    }
    const allocation = this.allocator.allocate(tableCount);
    if (allocation.offset === INVALID_MESHLET_ALLOCATION)
      throw new RangeError("VT virtual page capacity exhausted");
    const s0Sem = sources[0]?.directory.planes[0]?.semantic;
    const s1Sem = sources[1]?.directory.planes[0]?.semantic;
    const s2Sem = sources[2]?.directory.planes[0]?.semantic;
    const isGroupedNtc =
      shared &&
      sources.length === 3 &&
      (s0Sem === "color-rgb" || s0Sem === "color-rgba") &&
      (s1Sem === "normal-xy" || s1Sem === "data-rg") &&
      (s2Sem === "data-rgb" || s2Sem === "data-rgba") &&
      sources.every((s) => s.directory.items.some((it) => it.kind === "ntc-guided-bc" || it.kind === "oprc-procedural-bc"));
    const group: SharedTableGroup | null = shared
      ? {
          allocation,
          count: tableCount,
          members: new Array(sources.length).fill(null),
          pagesByOffset: Array.from({ length: tableCount }, () => new Array(sources.length).fill(null)),
          groupedNtc: isGroupedNtc,
          bootstrappedOffsets: new Set<number>(),
          liveCount: sources.length,
        }
      : null;
    const createdRecords: Source[] = [];
    const allPages: Page[] = [];
    const result = new Map<ImageTextureSource, ReadonlyMap<number, VirtualTextureRoute>>();
    try {
      for (let channel = 0; channel < perSourcePlans.length; channel++) {
        const plan = perSourcePlans[channel]!;
        const source = plan.source;
        const profiles = source.directory.planes;
        const pages: Page[] = [];
        const routes = new Map<number, VirtualTextureRoute>();
        const record: Source = {
          source,
          generation: ++this.generation,
          allocation,
          group,
          channel,
          pages,
          routes,
          cpuBytes: plan.cpuBytes,
          abort: new AbortController(),
          live: true,
          bootstrap: null,
          retirement: null,
        };
        if (group) {
          group.members[channel] = record;
        }
        let next = allocation.offset;
        let localOffset = 0;
        for (const [index, profile] of profiles.entries()) {
          if (profile.mode !== "virtual" || imagePlaneConstant(profile)) continue;
          const pool = this.pool(imageGpuFormat(profile.semantic, this.graphics.device.features.has("texture-compression-bc")));
          const mips: VirtualTextureMipRoute[] = [];
          const tail = plan.tails.get(index)!;
          let tailId = -1;
          for (let mip = 0; mip < source.directory.mipCount; mip++) {
            const width = Math.max(1, Math.floor(source.directory.width / 2 ** mip));
            const height = Math.max(1, Math.floor(source.directory.height / 2 ** mip));
            const gridWidth = Math.ceil(width / 128);
            if (mip > tail.first) {
              mips.push({
                width,
                height,
                gridWidth: 1,
                base: tailId,
                origin: tail.levels[mip - tail.first]!.origin,
              });
              continue;
            }
            const base = next;
            const pinned = mip === tail.first;
            if (pinned) tailId = base;
            const pagesAtLevel = pinned ? 1 : gridWidth * Math.ceil(height / 128);
            for (let tile = 0; tile < pagesAtLevel; tile++) {
              const x = tile % gridWidth;
              const y = Math.floor(tile / gridWidth);
              const pageObj: Page = {
                id: next++,
                channel,
                localOffset,
                group,
                plan: source.pages.page(index, mip, x, y),
                hasTail: pinned,
                source: record,
                profile: index,
                level: mip,
                x,
                y,
                pool,
                pinned,
                parents: [],
                parentLevels: [],
                directChildren: [],
                tailPage: null,
                refs: 0,
                slot: VT_MISSING,
                generation: 0,
                bootstrapSlot: VT_MISSING,
                bootstrapGeneration: 0,
                lastUsed: -1,
                evictedFrame: -1,
                evictedView: -1,
                primaryWantedFrame: -1,
                queryWantedFrame: -1,
                importantFrame: -1,
                attempts: 0,
                everResident: false,
              };
              pages.push(pageObj);
              allPages.push(pageObj);
              if (group) {
                group.pagesByOffset[localOffset]![channel] = pageObj;
              }
              localOffset++;
            }
            mips.push({ width, height, gridWidth, base, origin: [0, 0] });
          }
          routes.set(
            index,
            Object.freeze({
              table: this.table,
              tableView: this.tableView,
              atlas: pool.texture,
              atlasView: pool.view,
              tailFirst: tail.first,
              screenPriority: this.settings.screenPriority,
              channel,
              mips: Object.freeze(mips),
            }),
          );
        }
        const pagesById = new Map<number, Page>();
        for (const page of pages) {
          pagesById.set(page.id, page);
        }
        for (const page of pages) {
          if (page.pinned) continue;
          const route = routes.get(page.profile)!;
          const fine = route.mips[page.level]!;
          const tailPage = pagesById.get(route.mips[route.tailFirst]!.base) ?? null;
          page.tailPage = tailPage;
          for (let level = page.level + 1; level <= route.tailFirst; level++) {
            const coarse = route.mips[level]!;
            const levelParents: Page[] = [];
            if (level === route.tailFirst) {
              const parent = pagesById.get(coarse.base)!;
              page.parents.push(coarse.base);
              levelParents.push(parent);
              page.parentLevels.push(levelParents);
              if (level === page.level + 1) {
                parent.directChildren.push(page);
              }
              continue;
            }
            const x0 = Math.floor((((page.x * 128) / fine.width) * coarse.width) / 128);
            const y0 = Math.floor((((page.y * 128) / fine.height) * coarse.height) / 128);
            const x1 = Math.min(
              coarse.gridWidth,
              Math.ceil(((Math.min((page.x + 1) * 128, fine.width) / fine.width) * coarse.width) / 128),
            );
            const y1 = Math.min(
              Math.ceil(coarse.height / 128),
              Math.ceil(((Math.min((page.y + 1) * 128, fine.height) / fine.height) * coarse.height) / 128),
            );
            for (let y = y0; y < y1; y++)
              for (let x = x0; x < x1; x++) {
                const parentId = coarse.base + y * coarse.gridWidth + x;
                const parent = pagesById.get(parentId)!;
                page.parents.push(parentId);
                levelParents.push(parent);
                if (level === page.level + 1) {
                  parent.directChildren.push(page);
                }
              }
            page.parentLevels.push(levelParents);
          }
        }
        createdRecords.push(record);
        result.set(source, routes);
      }
      // Pre-validate pinned tail capacity across free slots + evictable non-pinned pages
      // BEFORE mutating any pool so genuine exhaustion fails atomically with zero side effects.
      const neededPinnedByPool = new Map<Pool, number>();
      for (const page of allPages) {
        if (!page.pinned) continue;
        neededPinnedByPool.set(page.pool, (neededPinnedByPool.get(page.pool) ?? 0) + 1);
      }
      for (const [pool, needed] of neededPinnedByPool) {
        let evictable = 0;
        for (const owner of pool.owners.values()) {
          if (!owner.pinned) evictable++;
        }
        if (pool.free.length + evictable < needed) {
          throw new RangeError("VT protected tails exceed physical pool capacity");
        }
      }
      const victimLists = new Map<Pool, Page[]>();
      const nextVictim = (pool: Pool): Page | undefined => {
        let list = victimLists.get(pool);
        if (!list) {
          list = [];
          for (const owner of pool.owners.values()) {
            if (!owner.pinned) list.push(owner);
          }
          // Pop from the tail: prefer coldest canEvict() pages first, then non-admitted,
          // then admitted fine mips (smallest level = finest mip -> minimal fallback cost).
          const tier = (p: Page) => (this.canEvict(p) ? 2 : !this.admitted.has(p) ? 1 : 0);
          list.sort(
            (a, b) =>
              tier(a) - tier(b) ||
              b.lastUsed - a.lastUsed ||
              b.level - a.level ||
              b.id - a.id,
          );
          victimLists.set(pool, list);
        }
        return list.pop();
      };
      const evictedVictims: Page[] = [];
      for (const page of allPages) {
        if (!page.pinned) continue;
        let slot = page.pool.free.pop();
        if (slot === undefined) {
          const victim = nextVictim(page.pool);
          if (!victim) {
            throw new RangeError("VT protected tails exceed physical pool capacity");
          }
          slot = victim.slot;
          if (this.prefetched.delete(victim)) this.prefetchUnused++;
          victim.slot = VT_MISSING;
          victim.generation = 0;
          victim.evictedFrame = this.observedFrame;
          victim.evictedView = this.view;
          victim.pool.owners.delete(slot);
          this.resident.delete(victim);
          this.evictions++;
          evictedVictims.push(victim);
        }
        page.reserved = { slot, generation: 0 };
        page.reserved.generation = this.nextGeneration(page.pool, slot);
      }
      if (evictedVictims.length > 0) {
        // Immediately detach evicted cache victims from the GPU page table before any
        // hidden bootstrap transcode batch can overwrite their reclaimed physical slots.
        this.flushImmediateMappings(evictedVictims);
        this.pumpDirty = true;
      }
      this.invalidateRange(allocation.offset, tableCount, command);
      this.writeSnapshot();
      for (const record of createdRecords) {
        this.sources.set(record.source, record);
        for (const page of record.pages) {
          if (this.snapshot[page.id] === undefined || page.channel === 0) {
            this.snapshot[page.id] = page;
          }
          if (page.pinned) {
            page.pool.pinned++;
          }
        }
      }
      this.routeBytes += totalRouteBytes;
      this.cpuBytes += totalCpuBytes;
      command.onAborted.addOne(() => {
        for (const record of createdRecords) {
          void this.retire(record, Promise.resolve());
        }
      });
      return result;
    } catch (error) {
      for (const page of allPages) {
        if (page.reserved) {
          page.pool.free.push(page.reserved.slot);
        }
      }
      this.allocator.free(allocation);
      throw error;
    }
  }

  private writeSnapshot(): void {
    // Copy only when a frame has actually retained this identity domain. Cold
    // staging of hundreds of sources must not copy the growing page array for
    // every texture. Delayed observations keep their original page objects.
    if (this.snapshotShared) {
      this.snapshot = this.snapshot.slice();
      this.snapshotShared = false;
    }
  }

  async bootstrap(
    source: ImageTextureSource,
    publication: GPUCommandContext,
    signal?: AbortSignal,
    batch?: (record: (command: ImageRecordCommand) => "recorded" | "needs-drain" | void) => Promise<void>,
  ): Promise<void> {
    const record = this.sources.get(source);
    if (!record) return;
    if (!record.live || publication.closed || this.stopped) {
      throw new Error("VT bootstrap was cancelled before preparation");
    }
    if (record.bootstrap) return record.bootstrap;
    record.bootstrap = (async () => {
      await this.ready;
      const needsImageTranscoder = source.directory.planes.some(
        (plane, planeIndex) =>
          plane.mode === "virtual" &&
          plane.target !== "r8" &&
          !imagePlaneConstant(plane) &&
          source.directory.items.some((item) => item.plane === planeIndex && item.kind === "image"),
      );
      const needsMicroNtcTranscoder = source.directory.planes.some(
        (plane, planeIndex) =>
          plane.mode === "virtual" &&
          plane.target !== "r8" &&
          !imagePlaneConstant(plane) &&
          source.directory.items.some((item) => item.plane === planeIndex && item.kind === "ntc-guided-bc"),
      );
      const needsOprcProceduralTranscoder = source.directory.planes.some(
        (plane, planeIndex) =>
          plane.mode === "virtual" &&
          plane.target !== "r8" &&
          !imagePlaneConstant(plane) &&
          source.directory.items.some((item) => item.plane === planeIndex && item.kind === "oprc-procedural-bc"),
      );
      const portableSemantics = source.directory.planes.filter((plane) =>
        plane.mode === "virtual" && plane.target !== "r8" && !imagePlaneConstant(plane) &&
        !this.graphics.device.features.has("texture-compression-bc")
      ).map((plane) => plane.semantic);
      if (needsImageTranscoder || needsMicroNtcTranscoder || needsOprcProceduralTranscoder || portableSemantics.length > 0) {
        this.transcoder ??= await this.graphics.prepareImageTranscoder();
        if (portableSemantics.length > 0) {
          await this.transcoder.preparePortableBc(portableSemantics);
        }
        if (needsImageTranscoder) {
          await this.transcoder.prepare(
            source.directory.planes.filter(
              (plane, planeIndex) =>
                plane.mode === "virtual" &&
                !imagePlaneConstant(plane) &&
                source.directory.items.some((item) => item.plane === planeIndex && item.kind === "image"),
            ),
          );
        }
        if (needsMicroNtcTranscoder) {
          await this.transcoder.prepareMicroNtcGuidedBc();
        }
        if (needsOprcProceduralTranscoder) {
          await this.transcoder.prepareOprcProceduralBc();
        }
      }
      const abort = new AbortController();
      publication.onAborted.addOne(() => abort.abort());
      const combined = AbortSignal.any([record.abort.signal, abort.signal, ...(signal ? [signal] : [])]);
      const tailPages = record.pages.filter((page) => page.hasTail);
      const loaded: Array<{ page: Page; slot: number; generation: number; lease: ImageTextureLease }> =
        new Array(tailPages.length);
      try {
        let cursor = 0;
        const readWorker = async (): Promise<void> => {
          try {
            for (;;) {
              const index = cursor++;
              if (index >= tailPages.length) {
                return;
              }
              combined.throwIfAborted();
              const page = tailPages[index]!;
              const { slot, generation } = page.reserved!;
              const leases = await source.readPage(page.plan, combined, 0);
              if (leases.length !== 1) {
                for (const lease of leases) lease.close();
                throw new Error("Virtual tail page requires exactly one lease");
              }
              loaded[index] = { page, slot, generation, lease: leases[0]! };
            }
          } catch (error) {
            abort.abort(error);
            throw error;
          }
        };
        const results = await Promise.allSettled(
          Array.from({ length: Math.min(8, tailPages.length) }, readWorker)
        );
        for (const result of results) {
          if (result.status === "rejected") {
            throw combined.aborted ? combined.reason : result.reason;
          }
        }
        combined.throwIfAborted();
        if (!record.live || publication.closed || this.stopped) {
          throw new Error("VT bootstrap was cancelled");
        }
        const exactUploads: AtlasUpload[] = [];
        for (const { page, slot, lease } of loaded) {
          if (lease.result.representation === "decoded-image") {
            const dest = this.destination(page, slot);
            const region: ImageEncodeRegion = {
              srcX: page.plan.srcX,
              srcY: page.plan.srcY,
              width: VT_TILE_SIZE,
              height: VT_TILE_SIZE,
              destination: { texture: dest.texture, mip: 0, layer: dest.layer, x: dest.x, y: dest.y },
            };
            if (batch) {
              await batch((hidden) => {
                combined.throwIfAborted();
                if (!record.live || publication.closed || this.stopped) {
                  throw new Error("VT bootstrap was cancelled before recording");
                }
                const encodeLease = lease.retain();
                const status = this.transcoder!.recordRegions(hidden, encodeLease, [region]);
                if (status === "needs-drain") {
                  encodeLease.close();
                }
                return status;
              });
            } else {
              const encodeLease = lease.retain();
              const status = this.transcoder!.recordRegions(publication, encodeLease, [region]);
              if (status === "needs-drain") {
                encodeLease.close();
                throw new RangeError("VT bootstrap tail transcode exceeded GPU scratch budget");
              }
            }
            this.countPageUpload(page, VT_TILE_SIZE * VT_TILE_SIZE * 4);
          } else if (lease.item.kind === "ntc-guided-bc") {
            const grp = page.group;
            if (!grp?.groupedNtc) {
              throw new Error("MicroNTC virtual tail page requires a 3-plane groupedNtc SharedTableGroup");
            }
            if (!grp.bootstrappedOffsets.has(page.localOffset)) {
              const peers = grp.pagesByOffset[page.localOffset];
              const p0 = peers?.[0];
              const p1 = peers?.[1];
              const p2 = peers?.[2];
              if (!p0?.reserved || !p1?.reserved || !p2?.reserved) {
                throw new Error("Grouped MicroNTC tail peers are missing reserved physical slots");
              }
              grp.bootstrappedOffsets.add(page.localOffset);
              publication.onAborted.addOne(() => {
                grp.bootstrappedOffsets.delete(page.localOffset);
              });
              const payload = unpackMicroNtcTilePayload(new Uint8Array(lease.result.bytes));
              const d0 = this.destination(p0, p0.reserved.slot);
              const d1 = this.destination(p1, p1.reserved.slot);
              const d2 = this.destination(p2, p2.reserved.slot);
              const req: MicroNtcTileEncodeRequest = {
                payload,
                destPlane0: { texture: d0.texture, mip: 0, layer: d0.layer, x: d0.x, y: d0.y },
                destPlane1: { texture: d1.texture, mip: 0, layer: d1.layer, x: d1.x, y: d1.y },
                destPlane2: { texture: d2.texture, mip: 0, layer: d2.layer, x: d2.x, y: d2.y },
              };
              if (batch) {
                await batch((hidden) => {
                  combined.throwIfAborted();
                  if (!record.live || publication.closed || this.stopped) {
                    throw new Error("VT bootstrap was cancelled before MicroNTC recording");
                  }
                  return this.transcoder!.recordMicroNtcGuidedBc(hidden, [req]);
                });
              } else {
                const status = this.transcoder!.recordMicroNtcGuidedBc(publication, [req]);
                if (status === "needs-drain") {
                  grp.bootstrappedOffsets.delete(page.localOffset);
                  throw new RangeError("VT bootstrap MicroNTC tail transcode exceeded GPU ring budget");
                }
              }
              this.microNtcBatches++;
              this.microNtcTiles++;
              this.microNtcPages += 3;
              const perPlaneBytes = Math.round(lease.result.bytes.byteLength / 3);
              this.countPageUpload(p0, perPlaneBytes);
              this.countPageUpload(p1, perPlaneBytes);
              this.countPageUpload(p2, perPlaneBytes);
            }
          } else if (lease.item.kind === "oprc-procedural-bc") {
            const grp = page.group;
            if (!grp?.groupedNtc) {
              throw new Error("OPRC procedural virtual tail page requires a 3-plane groupedNtc SharedTableGroup");
            }
            if (!grp.bootstrappedOffsets.has(page.localOffset)) {
              const peers = grp.pagesByOffset[page.localOffset];
              const p0 = peers?.[0];
              const p1 = peers?.[1];
              const p2 = peers?.[2];
              if (!p0?.reserved || !p1?.reserved || !p2?.reserved) {
                throw new Error("Grouped OPRC tail peers are missing reserved physical slots");
              }
              grp.bootstrappedOffsets.add(page.localOffset);
              publication.onAborted.addOne(() => {
                grp.bootstrappedOffsets.delete(page.localOffset);
              });
              const payload = unpackOprcTilePayload(new Uint8Array(lease.result.bytes));
              const d0 = this.destination(p0, p0.reserved.slot);
              const d1 = this.destination(p1, p1.reserved.slot);
              const d2 = this.destination(p2, p2.reserved.slot);
              const req: OprcProceduralTileEncodeRequest = {
                payload,
                destPlane0: { texture: d0.texture, mip: 0, layer: d0.layer, x: d0.x, y: d0.y },
                destPlane1: { texture: d1.texture, mip: 0, layer: d1.layer, x: d1.x, y: d1.y },
                destPlane2: { texture: d2.texture, mip: 0, layer: d2.layer, x: d2.x, y: d2.y },
              };
              if (batch) {
                await batch((hidden) => {
                  combined.throwIfAborted();
                  if (!record.live || publication.closed || this.stopped) {
                    throw new Error("VT bootstrap was cancelled before OPRC recording");
                  }
                  return this.transcoder!.recordOprcProceduralBc(hidden, [req]);
                });
              } else {
                const status = this.transcoder!.recordOprcProceduralBc(publication, [req]);
                if (status === "needs-drain") {
                  grp.bootstrappedOffsets.delete(page.localOffset);
                  throw new RangeError("VT bootstrap OPRC tail transcode exceeded GPU ring budget");
                }
              }
              this.microNtcBatches++;
              this.microNtcTiles++;
              this.microNtcPages += 3;
              const perPlaneBytes = Math.round(lease.result.bytes.byteLength / 3);
              this.countPageUpload(p0, perPlaneBytes);
              this.countPageUpload(p1, perPlaneBytes);
              this.countPageUpload(p2, perPlaneBytes);
            }
          } else {
            const layout = this.pageStagingLayout(page, lease);
            if (lease.result.bytes.byteLength !== layout.rowBytes * layout.blockRows) {
              throw new Error("Virtual exact tail page byte extent mismatch");
            }
            exactUploads.push({ page, slot, lease, ...layout, src: new Uint8Array(lease.result.bytes) });
          }
        }
        if (exactUploads.length > 0) {
          this.encodeAtlasUploads(publication, exactUploads);
        }
        const overrides = new Map<Page, { slot: number; generation: number }>();
        for (const item of loaded) {
          item.page.bootstrapSlot = item.slot;
          item.page.bootstrapGeneration = item.generation;
          overrides.set(item.page, { slot: item.slot, generation: item.generation });
        }
        publication.onAborted.addOne(() => {
          for (const item of loaded) {
            item.page.bootstrapSlot = VT_MISSING;
            item.page.bootstrapGeneration = 0;
          }
        });
        this.propagateMappings(
          loaded.map((item) => item.page),
          publication,
          overrides,
        );
        publication.onFinished.addOne(() => {
          for (const item of loaded) {
            item.page.bootstrapSlot = VT_MISSING;
            item.page.bootstrapGeneration = 0;
            item.page.reserved = undefined;
            this.publishSlot(item.page, item.slot, item.generation, -1);
          }
        });
      } finally {
        for (const item of loaded) {
          item?.lease.close();
        }
      }
    })();
    return record.bootstrap;
  }

  /** Called before graph execution. The graph imports these exact objects and
   * encodes upload -> Surface -> feedback on its normal command transaction. */
  prepareFrame(command: GPUCommandContext, frame: number, key: string, collectFeedback = true): void {
    if (this.failure) throw new Error(this.failure);
    if (this.encoded || this.stopped) throw new Error("VT has an unfinished frame");
    if (key !== this.viewKey) {
      this.viewKey = key;
      this.view++;
      for (const batch of [...this.batches]) {
        for (const page of batch.pages) {
          this.discard(page);
        }
      }
      for (const page of [...this.readyPages]) {
        this.discard(page);
      }
      this.clearWanted(false);
      this.clearWanted(true);
      this.reconcileDemand();
      this.limited = false;
      this.limitedReleaseFrames = 0;
    }
    this.encoded = command;
    this.lastFrame = frame;
    this.snapshotShared = true;
    this.feedbackBuffer = collectFeedback
      ? this.feedback.begin(command, frame, this.view, this.snapshot, this.snapshot.length)
      : this.feedback.disabledBuffer;
    command.onAborted.addOne(() => {
      this.encoded = null;
    });
    command.onFinished.addOne(() => {
      this.encoded = null;
    });
    this.pump();
  }
  get frameFeedback(): GPUBuffer {
    return this.feedbackBuffer;
  }
  /** Prepared only when an actual query material samples VT. It uses the
   * existing IO/atlas owner, with a separate delayed demand channel. */
  async enableQueryFeedback(): Promise<void> {
    if (this.stopped) {
      throw new Error("VT owner is stopped");
    }
    this.queryFeedback ??= new VirtualTextureFeedback(
      this.graphics.device,
      (value) => this.observe(value, true),
      (error) => this.fail(error),
      this.graphics.resource_accounting,
    );
    await this.queryFeedback.ready;
  }

  /** A prepared batch holds demand through its final consumer fence. Keep the
   * small feedback ring for binding reuse, but release query-only residency
   * when the last batch retires. Late feedback cannot revive retired demand. */
  retainQueryDemand(): () => void {
    if (this.stopped || this.queryFeedback === null) {
      throw new Error("Query demand requires the prepared live feedback channel");
    }
    this.queryUsers++;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.queryUsers--;
      if (this.stopped || this.queryUsers !== 0) {
        return;
      }
      this.queryObservedFrame = Math.max(this.queryObservedFrame, this.lastFrame);
      this.clearWanted(true);
      this.queryGrants.clear();
      this.lastQueryGrant.clear();
      this.reconcileDemand();
    };
  }

  get queryFeedbackBuffers(): readonly GPUBuffer[] {
    if (this.queryFeedback === null) {
      throw new Error("Prepare query feedback before creating bindings");
    }
    return this.queryFeedback.gpuBuffers;
  }

  beginQueryFeedback(command: GPUCommandContext): GPUBuffer {
    if (this.stopped || this.encoded !== command || this.queryFeedback === null) {
      throw new Error("Query VT feedback requires the prepared ordinary VT frame and ready query channel");
    }
    if (this.queryFeedbackCommand !== null) {
      if (this.queryFeedbackCommand !== command) {
        throw new Error("Query VT feedback belongs to another command");
      }
      return this.queryFeedbackBuffer!;
    }
    this.queryFeedbackCommand = command;
    this.queryFeedbackBuffer = this.queryFeedback.begin(
      command,
      this.lastFrame,
      this.view,
      this.snapshot,
      this.snapshot.length,
    );
    command.onAborted.addOne(() => {
      this.queryFeedbackCommand = null;
    });
    command.onFinished.addOne(() => {
      this.queryFeedbackCommand = null;
    });
    return this.queryFeedbackBuffer;
  }

  /** Conservative batch-wide invalidation token. A finer mip/mapping change
   * changes this generation even if material constants remain unchanged.
   * Candidate generation is readable in its upload command; abort rolls back. */
  mappingGeneration(command?: GPUCommandContext): number {
    return this.mappingCandidate !== null && this.mappingCandidate.command === command
      ? this.mappingCandidate.generation
      : this.residencyRevision;
  }
  get resources(): readonly GPUTexture[] {
    return [this.table, ...[...this.pools.values()].map((pool) => pool.texture)];
  }

  setLinearPoolDemandHint(demand: ReadonlyMap<GPUTextureFormat, number>): void {
    for (const [format, weight] of demand) {
      if (weight > 0) {
        this.linearPoolDemandHint.set(format, (this.linearPoolDemandHint.get(format) ?? 0) + weight);
      }
    }
  }

  setPoolDemandHint(demand: ReadonlyMap<GPUTextureFormat, { sources: number; totalPages: number }>): void {
    for (const [format, info] of demand) {
      if (info.sources <= 0 && info.totalPages <= 0) {
        continue;
      }
      const prev = this.poolDemandHint.get(format);
      if (prev) {
        prev.sources += info.sources;
        prev.totalPages += info.totalPages;
      } else {
        this.poolDemandHint.set(format, { sources: info.sources, totalPages: info.totalPages });
      }
    }
  }

  encodeUploads(command: GPUCommandContext): void {
    if (this.encoded !== command) throw new Error("VT upload belongs to another frame");
    if (this.readyPages.size === 0) {
      return;
    }
    const selected: Upload[] = [];
    const maxPages = Math.min(192, Math.floor(this.settings.copies * 0.75));
    if (maxPages < 1) {
      return;
    }
    // Install rollback before reserving slots or encoding any copy. A staging
    // allocation/copy failure midway through the loop must still be abortable.
    command.onAborted.addOne(() => {
      for (const upload of selected) {
        if (!upload.victim) upload.page.pool.free.push(upload.slot);
        // Recording consumed the exclusive decoded inputs; retry must refetch.
        this.discard(upload.page);
      }
    });
    const victims = new Map<Pool, Page[]>();
    const coldCandidates = (pool: Pool): Page[] => {
      const prior = victims.get(pool);
      if (prior) {
        return prior;
      }
      const candidates: Page[] = [];
      for (const page of pool.owners.values()) {
        if (this.canEvict(page)) {
          candidates.push(page);
        }
      }
      candidates.sort((a, b) => b.lastUsed - a.lastUsed);
      victims.set(pool, candidates);
      return candidates;
    };
    let bytes = 0;
    const readySorted = [...this.readyPages].sort(
      (a, b) =>
        Number(b.refs > 0) - Number(a.refs > 0) ||
        b.level - a.level ||
        this.importance(b) - this.importance(a) ||
        a.id - b.id ||
        a.channel - b.channel,
    );
    const exactSelected: AtlasUpload[] = [];
    const decodedOrder: ImageBitmap[] = [];
    const decodedGroups = new Map<ImageBitmap, Array<{ page: Page; lease: ImageTextureLease }>>();
    const ntcTriples: Array<{
      readonly p0: Page;
      readonly p1: Page;
      readonly p2: Page;
      readonly lease: ImageTextureLease;
    }> = [];
    const seenNtcOffsets = new Set<string>();
    for (const page of readySorted) {
      if (!page.source.live || (!this.admitted.has(page) && (this.limited || page.pool.free.length === 0))) {
        this.discard(page);
        continue;
      }
      const lease = page.ready?.[0];
      if (!lease) {
        this.discard(page);
        continue;
      }
      if (lease.result.representation === "decoded-image") {
        let group = decodedGroups.get(lease.result.image);
        if (!group) {
          group = [];
          decodedGroups.set(lease.result.image, group);
          decodedOrder.push(lease.result.image);
        }
        group.push({ page, lease });
        continue;
      }
      if (lease.item.kind === "ntc-guided-bc" || lease.item.kind === "oprc-procedural-bc") {
        const grp = page.group;
        if (!grp?.groupedNtc) {
          this.discard(page);
          continue;
        }
        const tripleKey = `${grp.allocation.offset}:${page.localOffset}`;
        if (seenNtcOffsets.has(tripleKey)) {
          continue;
        }
        const peers = grp.pagesByOffset[page.localOffset];
        const p0 = peers?.[0];
        const p1 = peers?.[1];
        const p2 = peers?.[2];
        if (!p0?.source.live || !p1?.source.live || !p2?.source.live) {
          this.discard(page);
          continue;
        }
        seenNtcOffsets.add(tripleKey);
        ntcTriples.push({ p0, p1, p2, lease });
        continue;
      }
      const layout = this.pageStagingLayout(page, lease);
      if (lease.result.bytes.byteLength !== layout.rowBytes * layout.blockRows) {
        this.discard(page);
        throw new Error("Virtual exact page decoded byte extent mismatch");
      }
      const maxLiveStaging = Math.max(16 * 1024 ** 2, this.settings.uploadBytes * 2);
      if (
        selected.length >= maxPages ||
        bytes + layout.stagingBytes > this.settings.uploadBytes ||
        this.stagingBytes + bytes + layout.stagingBytes > maxLiveStaging
      ) {
        continue;
      }
      let slot = page.pool.free.pop();
      let victim: Page | undefined;
      if (slot === undefined) {
        victim = coldCandidates(page.pool).pop();
        if (!victim) {
          this.limited = true;
          continue;
        }
        slot = victim.slot;
      }
      const exact: AtlasUpload = {
        page,
        slot,
        lease,
        src: new Uint8Array(lease.result.bytes),
        blockRows: layout.blockRows,
        rowBytes: layout.rowBytes,
      };
      exactSelected.push(exact);
      selected.push({ page, slot, generation: 0, victim, lease, exact });
      bytes += layout.stagingBytes;
    }
    if ((ntcTriples.length > 0 || decodedOrder.length > 0) && this.transcoder) {
      // Card G.6a: Quiet-frame EMA marginal scheduling replaces the legacy 64-page bootstrap spike
      // and 2-page-per-3-frame steady stall (never drops to 0 pages/frame, zero fixed FPS ceiling).
      const nowMs = performance.now();
      if (this.lastTranscodeTimestampMs > 0) {
        const dt = nowMs - this.lastTranscodeTimestampMs;
        if (dt > 0.25 && dt < 250) {
          this.recordFrameDurationMs(dt);
        }
      }
      this.lastTranscodeTimestampMs = nowMs;
      if (ntcTriples.length > 0) {
        const ntcBudget = computeVtTranscodeFrameBudget({
          maxRemainingPages: maxPages - selected.length,
          pendingDemand: ntcTriples.length * 3,
          residentCount: this.resident.size,
          lastFrameMs: this.lastFrameDurationMs,
          emaFrameMs: this.emaFrameMs,
          singleKernelNtc: true,
          amortizationOff: captureAmortizationOff("vt.bc7-transcode-rate"),
        });
        // Bounded <= 2 MiB MicroNTC ring supports up to 8 triples = 24 physical BC7/BC5/BC7 tiles per dispatch.
        const maxTriples = Math.min(8, Math.floor(ntcBudget.maxPages / 3));
        const ntcRequests: MicroNtcTileEncodeRequest[] = [];
        const ntcPendingUploads: Upload[] = [];
        const ntcDecodedBytes: number[] = [];
        const oprcRequests: OprcProceduralTileEncodeRequest[] = [];
        const oprcPendingUploads: Upload[] = [];
        const oprcDecodedBytes: number[] = [];
        const releaseReserved = (reserved: Array<{ page: Page; slot: number; victim?: Page }>) => {
          for (const r of reserved) {
            if (r.victim) {
              coldCandidates(r.page.pool).push(r.victim);
            } else {
              r.page.pool.free.push(r.slot);
            }
          }
        };
        for (const triple of ntcTriples) {
          if (ntcRequests.length + oprcRequests.length >= maxTriples) break;
          const peers: readonly [Page, Page, Page] = [triple.p0, triple.p1, triple.p2];
          if (peers.some((p) => !p.source.live || p.slot !== VT_MISSING)) {
            continue;
          }
          // Atomically reserve 3 physical slots across [BC7 sRGB, BC5 Linear, BC7 Linear]; rollback all if any pool lacks space.
          const reserved: Array<{ page: Page; slot: number; victim?: Page }> = [];
          let ok = true;
          for (const peer of peers) {
            let slot = peer.pool.free.pop();
            let victim: Page | undefined;
            if (slot === undefined) {
              victim = coldCandidates(peer.pool).pop();
              if (!victim) {
                this.limited = true;
                ok = false;
                break;
              }
              slot = victim.slot;
            }
            reserved.push({ page: peer, slot, victim });
          }
          if (!ok) {
            releaseReserved(reserved);
            continue;
          }
          if (triple.lease.result.representation === "decoded-image") {
            releaseReserved(reserved);
            continue;
          }
          const d0 = this.destination(peers[0], reserved[0]!.slot);
          const d1 = this.destination(peers[1], reserved[1]!.slot);
          const d2 = this.destination(peers[2], reserved[2]!.slot);
          const perPlaneBytes = Math.round(triple.lease.result.bytes.byteLength / 3);
          if (triple.lease.item.kind === "oprc-procedural-bc") {
            let oprcPayload;
            try {
              oprcPayload = unpackOprcTilePayload(new Uint8Array(triple.lease.result.bytes));
            } catch (error) {
              releaseReserved(reserved);
              for (const peer of peers) this.discard(peer);
              this.fail(error);
              continue;
            }
            oprcRequests.push({
              payload: oprcPayload,
              destPlane0: { texture: d0.texture, mip: 0, layer: d0.layer, x: d0.x, y: d0.y },
              destPlane1: { texture: d1.texture, mip: 0, layer: d1.layer, x: d1.x, y: d1.y },
              destPlane2: { texture: d2.texture, mip: 0, layer: d2.layer, x: d2.x, y: d2.y },
            });
            for (const r of reserved) {
              oprcPendingUploads.push({
                page: r.page,
                slot: r.slot,
                generation: 0,
                victim: r.victim,
                lease: r.page.ready?.[0] ?? triple.lease,
              });
              oprcDecodedBytes.push(perPlaneBytes);
            }
          } else {
            let payload;
            try {
              payload = unpackMicroNtcTilePayload(new Uint8Array(triple.lease.result.bytes));
            } catch (error) {
              releaseReserved(reserved);
              for (const peer of peers) this.discard(peer);
              this.fail(error);
              continue;
            }
            ntcRequests.push({
              payload,
              destPlane0: { texture: d0.texture, mip: 0, layer: d0.layer, x: d0.x, y: d0.y },
              destPlane1: { texture: d1.texture, mip: 0, layer: d1.layer, x: d1.x, y: d1.y },
              destPlane2: { texture: d2.texture, mip: 0, layer: d2.layer, x: d2.x, y: d2.y },
            });
            for (const r of reserved) {
              ntcPendingUploads.push({
                page: r.page,
                slot: r.slot,
                generation: 0,
                victim: r.victim,
                lease: r.page.ready?.[0] ?? triple.lease,
              });
              ntcDecodedBytes.push(perPlaneBytes);
            }
          }
        }
        if (ntcRequests.length > 0) {
          const status = this.transcoder.recordMicroNtcGuidedBc(command, ntcRequests);
          if (status === "needs-drain") {
            for (const upload of ntcPendingUploads) {
              if (upload.victim) {
                coldCandidates(upload.page.pool).push(upload.victim);
              } else {
                upload.page.pool.free.push(upload.slot);
              }
            }
          } else {
            this.microNtcBatches++;
            this.microNtcTiles += ntcRequests.length;
            this.microNtcPages += ntcPendingUploads.length;
            for (let i = 0; i < ntcPendingUploads.length; i++) {
              const upload = ntcPendingUploads[i]!;
              this.countPageUpload(upload.page, ntcDecodedBytes[i]!);
              selected.push(upload);
            }
          }
        }
        if (oprcRequests.length > 0) {
          const status = this.transcoder.recordOprcProceduralBc(command, oprcRequests);
          if (status === "needs-drain") {
            for (const upload of oprcPendingUploads) {
              if (upload.victim) {
                coldCandidates(upload.page.pool).push(upload.victim);
              } else {
                upload.page.pool.free.push(upload.slot);
              }
            }
          } else {
            this.microNtcBatches++;
            this.microNtcTiles += oprcRequests.length;
            this.microNtcPages += oprcPendingUploads.length;
            for (let i = 0; i < oprcPendingUploads.length; i++) {
              const upload = oprcPendingUploads[i]!;
              this.countPageUpload(upload.page, oprcDecodedBytes[i]!);
              selected.push(upload);
            }
          }
        }
      }
      if (decodedOrder.length > 0) {
      const budget = computeVtTranscodeFrameBudget({
        maxRemainingPages: maxPages - selected.length,
        pendingDemand: decodedOrder.length,
        residentCount: this.resident.size,
        lastFrameMs: this.lastFrameDurationMs,
        emaFrameMs: this.emaFrameMs,
        singleKernelNtc: this.hasMicroNtcSources(),
        amortizationOff: captureAmortizationOff("vt.bc7-transcode-rate"),
      });
      const maxDecodedSuperTiles = budget.maxSuperTiles;
      const maxDecodedSuperTilePixels = budget.maxSuperTilePixels;
      const maxDecodedPages = budget.maxPages;
      let decodedTilesRecorded = 0;
      let superTilesRecorded = 0;
      let superTilePixelsRecorded = 0;
      for (const bitmap of decodedOrder) {
        if (superTilesRecorded >= maxDecodedSuperTiles || decodedTilesRecorded >= maxDecodedPages) {
          break;
        }
        const rawGroup = decodedGroups.get(bitmap)!;
        const nextItem = rawGroup[0]?.lease.item;
        const nextPixels = nextItem ? nextItem.width * nextItem.height : 0;
        if (superTilesRecorded > 0 && superTilePixelsRecorded + nextPixels > maxDecodedSuperTilePixels) {
          continue;
        }
        const groupUploads: Upload[] = [];
        const regions: ImageEncodeRegion[] = [];
        for (const { page, lease } of rawGroup) {
          if (decodedTilesRecorded + groupUploads.length >= maxDecodedPages) {
            break;
          }
          let slot = page.pool.free.pop();
          let victim: Page | undefined;
          if (slot === undefined) {
            victim = coldCandidates(page.pool).pop();
            if (!victim) {
              this.limited = true;
              continue;
            }
            slot = victim.slot;
          }
          const dest = this.destination(page, slot);
          regions.push({
            srcX: page.plan.srcX,
            srcY: page.plan.srcY,
            width: VT_TILE_SIZE,
            height: VT_TILE_SIZE,
            destination: { texture: dest.texture, mip: 0, layer: dest.layer, x: dest.x, y: dest.y },
          });
          groupUploads.push({ page, slot, generation: 0, victim, lease });
        }
        if (groupUploads.length === 0) {
          continue;
        }
        const encodeLease = groupUploads[0]!.lease.retain();
        const status = this.transcoder.recordRegions(command, encodeLease, regions);
        if (status === "needs-drain") {
          encodeLease.close();
          for (const upload of groupUploads) {
            if (upload.victim) {
              coldCandidates(upload.page.pool).push(upload.victim);
            } else {
              upload.page.pool.free.push(upload.slot);
            }
          }
          break;
        }
        let minX = Infinity;
        let minY = Infinity;
        let maxX = 0;
        let maxY = 0;
        for (const r of regions) {
          if (r.srcX < minX) minX = r.srcX;
          if (r.srcY < minY) minY = r.srcY;
          if (r.srcX + r.width > maxX) maxX = r.srcX + r.width;
          if (r.srcY + r.height > maxY) maxY = r.srcY + r.height;
        }
        const actualUploadBytes = Math.max(0, maxX - minX) * Math.max(0, maxY - minY) * 4;
        const perPageDecoded = Math.round(actualUploadBytes / groupUploads.length);
        for (const upload of groupUploads) {
          this.countPageUpload(upload.page, perPageDecoded);
          selected.push(upload);
        }
        decodedTilesRecorded += groupUploads.length;
        superTilesRecorded++;
        superTilePixelsRecorded += nextPixels;
      }
      }
    }
    if (selected.length !== 0) {
      if (this.residencyRevision >= 0xfffffffe) {
        throw new RangeError("VT mapping generation exhausted; retire the owner before reuse");
      }
      if (exactSelected.length > 0) {
        this.encodeAtlasUploads(command, exactSelected);
      }
      const overrides = new Map<Page, { slot: number; generation: number }>();
      const roots: Page[] = [];
      for (const upload of selected) {
        const generation = this.nextGeneration(upload.page.pool, upload.slot);
        upload.generation = generation;
        if (upload.victim) {
          overrides.set(upload.victim, { slot: VT_MISSING, generation: 0 });
          roots.push(upload.victim);
        }
        overrides.set(upload.page, { slot: upload.slot, generation });
        roots.push(upload.page);
      }
      this.propagateMappings(roots, command, overrides);
      this.mappingCandidate = { command, generation: this.residencyRevision + 1 };
      command.onAborted.addOne(() => {
        this.mappingCandidate = null;
      });
    }
    command.onFinished.addOne(() => {
      for (const upload of selected) {
        if (upload.victim) {
          if (this.prefetched.delete(upload.victim)) this.prefetchUnused++;
          upload.victim.slot = VT_MISSING;
          upload.victim.generation = 0;
          upload.victim.evictedFrame = this.observedFrame;
          upload.victim.evictedView = this.view;
          this.resident.delete(upload.victim);
          this.evictions++;
        }
        this.publishSlot(upload.page, upload.slot, upload.generation, this.lastFrame);
        this.discard(upload.page);
      }
      if (selected.length) {
        this.lastPublication = this.lastFrame;
        this.residencyRevision++;
        this.mappingCandidate = null;
      }
      this.pump();
    });
  }
  finishFeedback(
    command: GPUCommandContext,
    hwFeedback?: Readonly<{ idsView: GPUTextureView; width: number; height: number }>,
  ): void {
    this.feedback.end(
      command,
      hwFeedback
        ? {
            idsView: hwFeedback.idsView,
            tableView: this.tableView,
            width: hwFeedback.width,
            height: hwFeedback.height,
          }
        : undefined,
    );
    if (this.queryFeedbackCommand === command) {
      this.queryFeedback!.end(command);
    }
    if (this.debugRequest && this.debugPreview && performance.now() >= this.nextDebugPreviewAt) {
      const request = this.debugRequest;
      let input: VirtualTextureAtlasInput | null = null;
      for (const source of this.sources.values()) {
        if (!source.live) continue;
        for (const [profile, route] of source.routes) {
          if (route.mips[0]!.base !== request.source || request.layer >= route.atlas.depthOrArrayLayers)
            continue;
          const pool = this.pools.get(route.atlas.format)!;
          const semantic = source.source.directory.planes[profile]!.semantic;
          input = {
            source: request.source,
            layer: request.layer,
            texture: route.atlas,
            view: route.atlasView,
            kind: route.atlas.format.endsWith("srgb")
              ? 1
              : semantic === "normal-xy"
                ? 2
                : route.atlas.format === "bc4-r-unorm" || route.atlas.format === "r8unorm"
                  ? 3
                  : 0,
            occupied: [...pool.owners.keys()]
              .filter((slot) => Math.floor(slot / 256) === request.layer)
              .map((slot) => slot % 256),
          };
        }
      }
      if (!input || this.debugPreview.encode(command, input, this.lastFrame)) {
        this.debugRequest = null;
        this.nextDebugPreviewAt = performance.now() + 500;
      }
    }
  }

  private publishSlot(page: Page, slot: number, generation: number, frame: number): void {
    page.slot = slot;
    page.generation = generation;
    page.lastUsed = Math.max(page.lastUsed, frame);
    page.pool.owners.set(slot, page);
    this.resident.add(page);
    if (page.everResident) {
      this.reloads++;
    }
    page.everResident = true;
    page.attempts = 0;
  }
  private pageStagingLayout(page: Page, lease: ImageTextureLease) {
    const exact = page.pool.texture.format === "r8unorm";
    const format = page.pool.texture.format;
    const blockBytes = exact ? 1 : format === "bc4-r-unorm" || format === "r16unorm" ? 8 : 16;
    const blockRows = exact ? 144 : 36;
    const rowBytes = exact ? 144 : 36 * blockBytes;
    const pitch = Math.ceil(rowBytes / 256) * 256;
    const alignment = portableAtlas(format) ? Math.max(256, this.graphics.device.limits.minStorageBufferOffsetAlignment) : 256;
    const stagingBytes = Math.ceil(pitch * blockRows / alignment) * alignment;
    if (lease.item.decodedBytes !== rowBytes * blockRows) {
      throw new Error("Virtual BC page decoded byte contract mismatch");
    }
    return { rowBytes, blockRows, pitch, stagingBytes };
  }
  private encodeAtlasUploads(command: GPUCommandContext, uploads: readonly AtlasUpload[]): void {
    if (uploads.length === 0) {
      return;
    }
    const pools = new Map<Pool, AtlasUpload[]>();
    const portable: AtlasUpload[] = [];
    for (const upload of uploads) {
      const pool = upload.page.pool;
      if (portableAtlas(pool.texture.format)) {
        portable.push(upload);
        continue;
      }
      let members = pools.get(pool);
      if (!members) {
        members = [];
        pools.set(pool, members);
      }
      members.push(upload);
    }
    const runs: { members: AtlasUpload[]; first: number; end: number; offset: number; pitch: number }[] = [];
    let size = 0;
    for (const members of pools.values()) {
      members.sort((left, right) => left.slot - right.slot);
      for (let first = 0; first < members.length;) {
        const head = members[first]!;
        const rowEnd = (Math.floor(head.slot / VT_ATLAS_TILES) + 1) * VT_ATLAS_TILES;
        let end = first + 1;
        while (end < members.length && members[end]!.slot < rowEnd &&
          members[end]!.slot === head.slot + end - first) {
          end++;
        }
        const pitch = Math.ceil(((end - first) * head.rowBytes) / 256) * 256;
        runs.push({ members, first, end, offset: size, pitch });
        size += pitch * head.blockRows;
        first = end;
      }
    }
    const alignment = Math.max(256, this.graphics.device.limits.minStorageBufferOffsetAlignment);
    const portableRegions = portable.map((upload) => {
      const pitch = Math.ceil(upload.rowBytes / 256) * 256;
      const offset = Math.ceil(size / alignment) * alignment;
      size = offset + pitch * upload.blockRows;
      return { upload, pitch, offset };
    });
    const staging = this.staging(command, size, portable.length > 0);
    const mapped = new Uint8Array(staging.getMappedRange());
    for (const run of runs) {
      for (let index = run.first; index < run.end; index++) {
        const upload = run.members[index]!;
        const column = (index - run.first) * upload.rowBytes;
        for (let row = 0; row < upload.blockRows; row++) {
          const start = row * upload.rowBytes;
          mapped.set(upload.src.subarray(start, start + upload.rowBytes), run.offset + row * run.pitch + column);
        }
      }
    }
    for (const { upload, pitch, offset } of portableRegions) {
      for (let row = 0; row < upload.blockRows; row++) {
        const start = row * upload.rowBytes;
        mapped.set(upload.src.subarray(start, start + upload.rowBytes), offset + row * pitch);
      }
    }
    staging.unmap();
    for (const run of runs) {
      const head = run.members[run.first]!;
      const destination = this.destination(head.page, head.slot);
      command.copyBufferToTexture(
        { buffer: staging, offset: run.offset, bytesPerRow: run.pitch, rowsPerImage: head.blockRows },
        { texture: destination.texture, mipLevel: 0, origin: [destination.x, destination.y, destination.layer] },
        [(run.end - run.first) * VT_TILE_SIZE, VT_TILE_SIZE, 1],
      );
    }
    if (portableRegions.length > 0) {
      this.transcoder!.recordPortableBc(command, portableRegions.map(({ upload, pitch, offset }) => ({
        semantic: upload.lease.directory.planes[upload.lease.item.plane]!.semantic,
        blocks: staging, offset, pitch, width: VT_TILE_SIZE, height: VT_TILE_SIZE,
        destination: { ...this.destination(upload.page, upload.slot), mip: 0 }
      })));
    }
    for (const upload of uploads) {
      this.countPageUpload(upload.page, upload.lease.item.decodedBytes);
    }
  }
  /** Cumulative recorded work, including commands later aborted. */
  private countPageUpload(page: Page, decodedBytes: number): void {
    this.uploadedBytes += decodedBytes;
    this.physicalCopyBytes += atlasPageBytes(page.pool.texture.format);
  }
  private resolveSnapshotPages(
    snapshot: readonly (Page | undefined)[],
    id: number,
    requireCurrent = true,
  ): readonly Page[] {
    const anchor = snapshot[id];
    if (!anchor) return [];
    if (!anchor.group) {
      if (!anchor.source.live || (requireCurrent && this.snapshot[id] !== anchor)) return [];
      return [anchor];
    }
    if (requireCurrent && this.snapshot[id]?.group !== anchor.group) return [];
    const peers = anchor.group.pagesByOffset[anchor.localOffset];
    if (!peers) return [];
    const live: Page[] = [];
    for (const peer of peers) {
      if (peer && peer.source.live) live.push(peer);
    }
    return live;
  }
  private observe(value: VirtualTextureObservation<readonly (Page | undefined)[]>, query = false): void {
    if (this.stopped) return;
    for (const id of value.used) {
      for (const page of this.resolveSnapshotPages(value.snapshot, id, false)) {
        page.lastUsed = Math.max(page.lastUsed, value.frame);
      }
    }
    // For missing wanted pages (including 1/8 HW VT Feedback misses), mark their finest resident
    // coarse ancestor as used so the eviction policy never reclaims an active fallback page.
    const fallbackUsed: Page[] = [];
    for (const id of value.wanted) {
      for (const page of this.resolveSnapshotPages(value.snapshot, id, false)) {
        if (page.slot !== VT_MISSING) continue;
        for (const parents of page.parentLevels) {
          let foundLevel = false;
          for (const parent of parents) {
            if (parent.slot !== VT_MISSING) {
              parent.lastUsed = Math.max(parent.lastUsed, value.frame);
              fallbackUsed.push(parent);
              foundLevel = true;
            }
          }
          if (foundLevel) break;
        }
      }
    }
    if (value.frame <= (query ? this.queryObservedFrame : this.observedFrame) || value.view !== this.view)
      return;
    if (query) {
      this.queryObservedFrame = value.frame;
      this.queryCursor = (this.queryCursor + 1) % VT_PAGE_CAPACITY;
      const epoch = Math.floor(value.frame / 8);
      if (epoch !== this.queryGrantEpoch) {
        this.queryGrantEpoch = epoch;
        this.queryGrants.clear();
      }
    } else {
      this.observedFrame = value.frame;
      this.observedView = value.view;
    }
    const mipRange = (ids: readonly number[]) => {
      let min = Infinity,
        max = -1;
      for (const id of ids) {
        for (const page of this.resolveSnapshotPages(value.snapshot, id, false)) {
          min = Math.min(min, page.level);
          max = Math.max(max, page.level);
        }
      }
      return [Number.isFinite(min) ? min : -1, max];
    };
    if (!query) {
      if (this.debugWanted && this.debugUsed) {
        this.debugWanted.clear();
        this.debugUsed.clear();
        for (const id of value.wanted) {
          for (const page of this.resolveSnapshotPages(value.snapshot, id, true)) {
            this.debugWanted.add(page);
          }
        }
        for (const id of value.used) {
          for (const page of this.resolveSnapshotPages(value.snapshot, id, true)) {
            this.debugUsed.add(page);
          }
        }
        for (const page of fallbackUsed) {
          this.debugUsed.add(page);
        }
      }
      let missingCount = 0;
      for (const id of value.wanted) {
        for (const page of this.resolveSnapshotPages(value.snapshot, id, false)) {
          if (page.slot === VT_MISSING) missingCount++;
        }
      }
      this.lastDemand = {
        wanted: value.wanted.length,
        used: value.used.length + fallbackUsed.length,
        missing: missingCount,
        targetMip: mipRange(value.wanted),
        actualMip:
          fallbackUsed.length === 0
            ? mipRange(value.used)
            : mipRange([...value.used, ...fallbackUsed.map((page) => page.id)]),
      };
    }
    let priorityChanged = false;
    if (!query)
      for (const id of value.important ?? []) {
        for (const page of this.resolveSnapshotPages(value.snapshot, id, true)) {
          priorityChanged ||= this.importance(page) === 0;
          page.importantFrame = value.frame;
          for (const parents of page.parentLevels)
            for (const parent of parents) parent.importantFrame = value.frame;
        }
      }
    const changed = this.updateWanted(value, query);
    if (!query) {
      if (this.prefetched.size)
        for (const id of value.wanted) {
          for (const page of this.resolveSnapshotPages(value.snapshot, id, false)) {
            if (this.prefetched.delete(page)) {
              if (page.slot !== VT_MISSING || page.ready) this.prefetchUseful++;
              else {
                this.prefetchLate++;
                if (page.pending?.speculative) this.discard(page);
              }
            }
          }
        }
      if (this.settings.prefetch && changed) this.updatePredictions(value.frame);
    }
    if (!query && this.limited) {
      let allBelow = true;
      for (const pool of this.pools.values()) {
        const cap = Math.max(0, pool.generations.length - pool.pinned);
        let count = 0;
        for (const page of this.desired) {
          if (!page.pinned && page.pool === pool) count++;
        }
        if (count > Math.floor(cap * 0.85)) {
          allBelow = false;
          break;
        }
      }
      if (allBelow) {
        this.limitedReleaseFrames++;
        if (this.limitedReleaseFrames >= 32) {
          this.limited = false;
          this.limitedReleaseFrames = 0;
        }
      } else {
        this.limitedReleaseFrames = 0;
      }
    }
    if (changed || query || (priorityChanged && this.limited)) {
      this.reconcileDemand();
    } else {
      this.unchangedFeedbacks++;
      // Usage/age changes can make a physical slot reclaimable even when the
      // wanted set is identical. Keep IO admission progressing in that case.
      if (this.unstartedLoads || priorityChanged) {
        this.pumpDirty = true;
        this.pump();
      }
    }
    const observations = this.graphics.instrumentation.observations;
    if (
      this.diagnosticDeviceEpoch === observations.runtime.deviceEpoch &&
      observations.runtime.acceptsObservations &&
      (observations.runtime.mode === "capture" || value.frame % 30 === 0)
    ) {
      observations.facts(
        query ? "VirtualTextureResidency/query" : "VirtualTextureResidency/primary",
        this.residencyRevision,
        {
          "vt.wanted": value.wanted.length,
          "vt.used": value.used.length,
          "vt.missing": query ? null : this.lastDemand.missing,
          "vt.uploadBytes": this.uploadedBytes,
          "vt.evictions": this.evictions,
        },
        value.frame,
        true,
        value.view,
        [
          "Accepted feedback only; snapshot identity checked by owner; exact FrameKey/issued serial unavailable",
        ],
      );
    }
  }

  private clearWanted(query: boolean): void {
    const wanted = query ? this.queryWanted : this.primaryWanted;
    const stamp = query ? "queryWantedFrame" : "primaryWantedFrame";
    const channel = query ? this.queryDemand : this.primaryDemand;
    for (const [page, count] of channel) {
      this.adjustReferences(page, -count);
      if (!query) page.importantFrame = -1;
    }
    for (const page of wanted) {
      page[stamp] = -1;
      if (!query) page.importantFrame = -1;
    }
    wanted.clear();
    channel.clear();
    if (!query) {
      this.prediction.clear();
      this.predicted.clear();
      this.predictionFrame = -1;
      this.prefetchUnused += this.prefetched.size;
      this.prefetched.clear();
    }
  }

  private updatePredictions(frame: number): void {
    if (frame - this.predictionFrame < 4) return;
    const time = performance.now();
    const frameMs =
      this.predictionFrame < 0
        ? 16.7
        : Math.min(50, (time - this.predictionTime) / Math.max(1, frame - this.predictionFrame));
    this.predictionFrame = frame;
    this.predictionTime = time;
    this.predicted.clear();
    const groups = new Map<VirtualTextureMipRoute, Page[]>();
    for (const page of this.primaryWanted) {
      if (page.pinned) continue;
      const mip = page.source.routes.get(page.profile)!.mips[page.level]!;
      const group = groups.get(mip);
      if (group) group.push(page);
      else groups.set(mip, [page]);
    }
    for (const [mip, pages] of groups) {
      const x = pages.reduce((sum, page) => sum + page.x, 0) / pages.length;
      const y = pages.reduce((sum, page) => sum + page.y, 0) / pages.length;
      const result = predictVirtualTextureMotion(
        this.prediction.get(mip),
        { frame, time, x, y },
        100 + Math.max(0, this.lastFrame - frame) * frameMs,
      );
      this.prediction.set(mip, result.motion);
      if (!result.dx && !result.dy) continue;
      for (const page of pages) {
        if (this.predicted.size >= 32) break;
        const plane = page.source.source.directory.planes[page.profile]!;
        let nx = page.x + result.dx,
          ny = page.y + result.dy;
        const height = Math.ceil(mip.height / 128);
        if (plane.addressU === "repeat") nx = (nx + mip.gridWidth) % mip.gridWidth;
        if (plane.addressV === "repeat") ny = (ny + height) % height;
        if (nx < 0 || nx >= mip.gridWidth || ny < 0 || ny >= height) continue;
        const candidateId = mip.base + ny * mip.gridWidth + nx;
        const candidateAnchor = this.snapshot[candidateId];
        const candidate = candidateAnchor?.group
          ? candidateAnchor.group.pagesByOffset[candidateAnchor.localOffset]?.[page.channel]
          : candidateAnchor;
        if (
          candidate &&
          candidate.source === page.source &&
          candidate.profile === page.profile &&
          candidate.refs === 0 &&
          candidate.slot === VT_MISSING &&
          !candidate.pending &&
          !candidate.ready
        )
          this.predicted.add(candidate);
      }
    }
    // Do not retain route keys of inactive sources/mips indefinitely.
    for (const mip of this.prediction.keys()) if (!groups.has(mip)) this.prediction.delete(mip);
  }

  private importance(page: Page): number {
    return Number(page.importantFrame >= 0 && this.observedFrame - page.importantFrame < 4);
  }

  private adjustReferences(page: Page, delta: number): void {
    const previous = page.refs;
    page.refs += delta;
    if (page.refs < 0) throw new Error("VT combined demand reference underflow");
    if (page.refs > 0) {
      if (previous === 0 && page.slot !== VT_MISSING) this.rescued++;
      this.desired.add(page);
    } else {
      this.desired.delete(page);
      // Keep dispatched or already-decoded pages alive when pool has free backing so
      // 16-phase TAA jitter boundary tiles finish uploading instead of decode/discard thrashing.
      if (!page.pending && !(page.ready && !this.limited && page.pool.free.length > 0)) this.discard(page);
    }
  }

  /** External VRAM pressure hint from GpuVramGovernor; shortens hold window and suppresses speculation. */
  setMemoryPressure(high: boolean): void {
    const next = Boolean(high);
    if (this.externalMemoryPressure === next) return;
    this.externalMemoryPressure = next;
    if (next) {
      for (const batch of this.batches) {
        if (batch.speculative) {
          for (const page of batch.pages) {
            if (page.pending === batch && page.refs === 0) this.discard(page);
          }
        }
      }
    }
  }

  private updateWanted(
    value: VirtualTextureObservation<readonly (Page | undefined)[]>,
    query: boolean,
  ): boolean {
    const wanted = query ? this.queryWanted : this.primaryWanted;
    const channel = query ? this.queryDemand : this.primaryDemand;
    const stamp = query ? "queryWantedFrame" : "primaryWantedFrame";
    const adjust = (page: Page, delta: number): void => {
      const count = (channel.get(page) ?? 0) + delta;
      if (count < 0) throw new Error("VT demand reference underflow");
      if (count === 0) channel.delete(page);
      else channel.set(page, count);
      this.adjustReferences(page, delta);
    };
    const closure = (page: Page, delta: number): void => {
      adjust(page, delta);
      for (const parents of page.parentLevels) for (const parent of parents) adjust(parent, delta);
    };
    let changed = false;
    for (const id of value.wanted) {
      for (const page of this.resolveSnapshotPages(value.snapshot, id, true)) {
        page[stamp] = value.frame;
        if (!wanted.has(page)) {
          wanted.add(page);
          closure(page, 1);
          changed = true;
        }
      }
    }
    // Hold across 24 frames (16 under pressure) aligned with the 16-frame Halton 1/8 HW VT Feedback
    // cycle so steady-state visible tiles never suffer premature drop/re-request thrashing.
    const holdWindow = query ? 1 : (this.limited || this.externalMemoryPressure) ? 16 : 24;
    for (const page of wanted) {
      if (value.frame - page[stamp] < holdWindow) continue;
      wanted.delete(page);
      page[stamp] = -1;
      closure(page, -1);
      changed = true;
    }
    return changed;
  }

  private reconcileDemand(): void {
    this.demandReconciliations++;
    // Speculation may use spare IO/slots, never displace a newly observed page.
    // Retain any speculative page that has itself become real demand.
    if (
      [...this.desired].some(
        (page) => !page.pinned && page.slot === VT_MISSING && !page.pending && !page.ready,
      )
    ) {
      for (const batch of this.batches)
        if (batch.speculative)
          for (const page of batch.pages) if (page.pending === batch && page.refs === 0) this.discard(page);
    }
    this.admitted.clear();
    const capacity = new Map<Pool, number>();
    for (const pool of this.pools.values()) {
      capacity.set(pool, pool.generations.length - pool.pinned);
    }
    // At most eight dispatched batches retain their existing physical admission
    // until publication. Include them in the same pool quota as current demand.
    for (const batch of this.batches) {
      for (const page of batch.pages) {
        if (batch.view === this.view && page.pending === batch && page.source.live) {
          this.admitted.add(page);
          capacity.set(page.pool, capacity.get(page.pool)! - 1);
        }
      }
    }
    // Most scenes fit their actual working set. In that case all channels can
    // be admitted exactly: no sort, fairness arbitration, or temporary ref Map.
    const needed = new Map<Pool, number>();
    for (const page of this.desired) {
      if (!page.pinned && !this.admitted.has(page)) needed.set(page.pool, (needed.get(page.pool) ?? 0) + 1);
    }
    if ([...needed].every(([pool, count]) => count <= capacity.get(pool)!)) {
      for (const page of this.desired) if (!page.pinned) this.admitted.add(page);
      if (this.limited) {
        const belowHysteresis = [...needed].every(
          ([pool, count]) => count <= Math.floor(capacity.get(pool)! * 0.85),
        );
        if (belowHysteresis) {
          this.limitedReleaseFrames++;
          if (this.limitedReleaseFrames >= 64) {
            this.limited = false;
            this.limitedReleaseFrames = 0;
          }
        } else {
          this.limitedReleaseFrames = 0;
        }
      }
      this.pumpDirty = true;
      this.unstartedLoads = true;
      this.pump();
      return;
    }
    const inReloadCooldown = (page: Page): boolean =>
      page.slot === VT_MISSING &&
      page.evictedView === this.view &&
      page.evictedFrame >= 0 &&
      this.observedFrame - page.evictedFrame < 120;
    const priority = [...this.desired]
      .filter((page) => !page.pinned)
      // Keep equal-mip resident/in-flight demand stable under pressure. TAA
      // boundary changes must not discard and re-read unpublished tiles; pages
      // recently evicted on this same view stay cooled down to prevent ping-pong.
      // Coarse dependencies still precede every finer page.
      .sort(
        (a, b) =>
          b.level - a.level ||
          Number(b.slot !== VT_MISSING) - Number(a.slot !== VT_MISSING) ||
          Number(!!b.pending) - Number(!!a.pending) ||
          Number(inReloadCooldown(a)) - Number(inReloadCooldown(b)) ||
          this.importance(b) - this.importance(a) ||
          ((a.id - this.queryCursor + VT_PAGE_CAPACITY) % VT_PAGE_CAPACITY) -
            ((b.id - this.queryCursor + VT_PAGE_CAPACITY) % VT_PAGE_CAPACITY),
      );
    const queryPriority = priority
      .filter((page) => this.queryDemand.has(page))
      .sort(
        (a, b) =>
          b.level - a.level ||
          Number(this.queryGrants.has(b)) - Number(this.queryGrants.has(a)) ||
          (this.lastQueryGrant.get(a) ?? -1) - (this.lastQueryGrant.get(b) ?? -1) ||
          a.id - b.id,
      );
    // Seven primary shares and one query share, with borrowing of unused
    // capacity. Coarse parents precede fine children inside each channel.
    // Query-only equal-mip demand rotates; newly visible demand cannot starve
    // all offscreen query pages indefinitely.
    for (const pool of this.pools.values()) {
      const total = capacity.get(pool)!;
      const queryReserve = this.queryDemand.size === 0 ? 0 : Math.max(1, Math.floor(total / 8));
      const admit = (matches: (page: Page) => boolean, quota: number, pages = priority): void => {
        for (const page of pages) {
          if (quota === 0 || capacity.get(pool) === 0) {
            break;
          }
          if (page.pool !== pool || this.admitted.has(page) || !matches(page)) {
            continue;
          }
          if (inReloadCooldown(page)) {
            continue;
          }
          this.admitted.add(page);
          if (pages === queryPriority && !this.primaryDemand.has(page)) {
            this.queryGrants.add(page);
            this.lastQueryGrant.set(page, this.queryGrantEpoch);
          }
          capacity.set(pool, capacity.get(pool)! - 1);
          quota--;
        }
      };
      admit((page) => this.primaryDemand.has(page), Math.max(0, total - queryReserve));
      admit((page) => this.queryDemand.has(page), queryReserve, queryPriority);
      admit(() => true, total);
    }
    let anyRejected = false;
    for (const page of priority) {
      if (!this.admitted.has(page)) {
        anyRejected = true;
        this.limited = true;
        this.limitedReleaseFrames = 0;
        this.discard(page);
      }
    }
    if (!anyRejected && this.limited) {
      this.limitedReleaseFrames = 0;
    }
    // Abandon only an entirely unwanted IO batch; retained pages rescue it.
    for (const batch of this.batches) {
      if (!batch.pages.some((page) => page.pending === batch && this.admitted.has(page) && page.source.live))
        batch.controller.abort();
    }
    this.pumpDirty = true;
    this.unstartedLoads = true;
    this.pump();
  }
  private pump(): void {
    if (this.stopped || this.failure || !this.pumpDirty || this.batches.size >= 24) {
      return;
    }
    this.pumpDirty = false;
    const pending = [...this.admitted]
      .filter(
        (page) =>
          !page.pinned && page.source.live && page.slot === VT_MISSING && !page.pending && !page.ready,
      )
      .sort(
        (a, b) =>
          b.level - a.level ||
          a.source.generation - b.source.generation ||
          a.source.source.deliveryOrder(a.plan.owners[0]!) - b.source.source.deliveryOrder(b.plan.owners[0]!),
      );
    const queuedCount = pending.length;
    this.unstartedLoads = queuedCount !== 0;
    if (pending.length === 0) {
      this.pumpPrefetch();
      return;
    }
    // IO admission must have physical backing, including every retained lease.
    // A coarse fallback can be in use every frame even when no longer admitted
    // as a target. Reading its replacement before it is reclaimable only churns
    // authenticated leases as the feedback boundary moves under pressure.
    const available = new Map<Pool, number>();
    for (const pool of this.pools.values()) {
      let slots = pool.free.length;
      if (slots === 0) {
        for (const page of pool.owners.values()) {
          if (this.canEvict(page)) {
            slots++;
          }
        }
      }
      available.set(pool, slots);
    }
    for (const batch of this.batches) {
      for (const page of batch.pages) {
        if (page.pending === batch) {
          available.set(page.pool, available.get(page.pool)! - 1);
        }
      }
    }
    // Coalesce 3-plane `groupedNtc` demand before slot accounting & IO dispatch:
    // all 3 peers share ONE `ntc-guided-bc` CAS payload, so we check backing across all 3 pools
    // atomically and dispatch only the leader (`channel 0`), which fans the lease out to peers 1 & 2.
    const seenGroupedNtc = new Set<string>();
    const admittedPending: Page[] = [];
    for (const page of pending) {
      if (this.isGroupedNtcPage(page)) {
        const key = `${page.group!.allocation.offset}:${page.localOffset}`;
        if (seenGroupedNtc.has(key)) continue;
        seenGroupedNtc.add(key);
        const peers = page.group!.pagesByOffset[page.localOffset]!;
        const p0 = peers[0], p1 = peers[1], p2 = peers[2];
        if (!p0 || !p1 || !p2 || !p0.source.live || !p1.source.live || !p2.source.live) continue;
        if (p0.slot !== VT_MISSING || p1.slot !== VT_MISSING || p2.slot !== VT_MISSING) continue;
        if (p0.pending || p1.pending || p2.pending || p0.ready || p1.ready || p2.ready) continue;
        // Decrement tentatively across all 3 pools (handling distinct or shared pools cleanly).
        const s0 = available.get(p0.pool)!;
        const s1 = available.get(p1.pool)! - (p1.pool === p0.pool ? 1 : 0);
        const s2 = available.get(p2.pool)! - (p2.pool === p0.pool ? 1 : 0) - (p2.pool === p1.pool ? 1 : 0);
        if (s0 <= 0 || s1 <= 0 || s2 <= 0) continue;
        available.set(p0.pool, available.get(p0.pool)! - 1);
        available.set(p1.pool, available.get(p1.pool)! - 1);
        available.set(p2.pool, available.get(p2.pool)! - 1);
        admittedPending.push(p0);
        continue;
      }
      const slots = available.get(page.pool)!;
      if (slots > 0) {
        available.set(page.pool, slots - 1);
        admittedPending.push(page);
      }
    }
    pending.length = 0;
    for (const page of admittedPending) pending.push(page);
    // Form physical batches FIRST. Sorting individual pages by importance
    // fragments ranges and can delay the very central pages it tries to help.
    // Central coverage chooses among these existing bounded IO opportunities.
    const groups: { pages: Page[]; owners: Set<string>; important: number }[] = [];
    for (const page of pending) {
      let group = groups.at(-1);
      const ownerKey = `${page.source.generation}:${page.plan.owners[0]!}`;
      if (
        !group ||
        group.pages.length === 16 ||
        (!group.owners.has(ownerKey) && group.owners.size >= 6) ||
        group.pages[0]!.pool !== page.pool ||
        group.pages[0]!.level !== page.level
      ) {
        group = { pages: [], owners: new Set(), important: 0 };
        groups.push(group);
      }
      group.pages.push(page);
      group.owners.add(ownerKey);
      group.important += this.importance(page);
    }
    if (this.settings.screenPriority)
      groups.sort((a, b) => b.pages[0]!.level - a.pages[0]!.level || b.important - a.important);
    let started = 0;
    for (const group of groups) {
      if (this.batches.size >= 24) break;
      this.dispatchPages(group.pages, false);
      started += group.pages.length;
    }
    this.unstartedLoads = started < queuedCount;
    if (!this.unstartedLoads) this.pumpPrefetch();
  }

  private pumpPrefetch(): void {
    if (
      !this.settings.prefetch ||
      this.limited ||
      this.externalMemoryPressure ||
      this.predicted.size === 0 ||
      this.batches.size >= 24 ||
      this.prefetched.size >= 32 ||
      [...this.batches].some((batch) => batch.speculative)
    )
      return;
    const now = performance.now();
    const elapsed = this.prefetchBudgetAt === 0 ? 0 : Math.max(0, now - this.prefetchBudgetAt);
    this.prefetchBudgetAt = now;
    this.prefetchByteTokens = Math.min(256 * 1024, this.prefetchByteTokens + (elapsed * 256 * 1024) / 1000);
    this.prefetchPageTokens = Math.min(32, this.prefetchPageTokens + (elapsed * 32) / 1000);
    if (this.prefetchPageTokens < 1) return;
    const candidates = [...this.predicted]
      .filter(
        (page) =>
          page.source.live &&
          page.refs === 0 &&
          page.slot === VT_MISSING &&
          !page.pending &&
          !page.ready &&
          (!this.isGroupedNtcPage(page) || page.channel === 0),
      )
      .sort((a, b) => this.importance(b) - this.importance(a) || b.level - a.level || a.id - b.id);
    const first = candidates[0];
    if (!first) return;
    const freeSlots = new Map<Pool, number>();
    for (const pool of this.pools.values()) freeSlots.set(pool, pool.free.length);
    for (const batch of this.batches)
      for (const page of batch.pages)
        if (page.pending === batch) freeSlots.set(page.pool, (freeSlots.get(page.pool) ?? 0) - 1);
    const slots = freeSlots.get(first.pool) ?? 0;
    // Only free backing is eligible. No speculation-driven eviction or growth.
    if (slots <= 0) return;
    let bytes = 0;
    const pages: Page[] = [];
    const maxPages = Math.min(8, slots, 32 - this.prefetched.size, Math.floor(this.prefetchPageTokens));
    for (const page of candidates) {
      if (page.source !== first.source || page.level !== first.level || page.pool !== first.pool) continue;
      if (pages.length >= maxPages) break;
      if (bytes + page.plan.encodedBytes > this.prefetchByteTokens) continue;
      if (this.isGroupedNtcPage(page)) {
        const peers = page.group!.pagesByOffset[page.localOffset]!;
        const p0 = peers[0], p1 = peers[1], p2 = peers[2];
        if (!p0 || !p1 || !p2 || !p0.source.live || !p1.source.live || !p2.source.live) continue;
        if (p0.slot !== VT_MISSING || p1.slot !== VT_MISSING || p2.slot !== VT_MISSING) continue;
        if (p0.pending || p1.pending || p2.pending || p0.ready || p1.ready || p2.ready) continue;
        const s0 = freeSlots.get(p0.pool) ?? 0;
        const s1 = (freeSlots.get(p1.pool) ?? 0) - (p1.pool === p0.pool ? 1 : 0);
        const s2 = (freeSlots.get(p2.pool) ?? 0) - (p2.pool === p0.pool ? 1 : 0) - (p2.pool === p1.pool ? 1 : 0);
        if (s0 <= 0 || s1 <= 0 || s2 <= 0) continue;
        freeSlots.set(p0.pool, (freeSlots.get(p0.pool) ?? 0) - 1);
        freeSlots.set(p1.pool, (freeSlots.get(p1.pool) ?? 0) - 1);
        freeSlots.set(p2.pool, (freeSlots.get(p2.pool) ?? 0) - 1);
        bytes += page.plan.encodedBytes;
        pages.push(p0);
        for (const peer of [p0, p1, p2]) {
          this.predicted.delete(peer);
          this.prefetched.add(peer);
          this.admitted.add(peer);
        }
        continue;
      }
      if ((freeSlots.get(page.pool) ?? 0) <= 0) continue;
      freeSlots.set(page.pool, (freeSlots.get(page.pool) ?? 0) - 1);
      bytes += page.plan.encodedBytes;
      pages.push(page);
      this.predicted.delete(page);
      this.prefetched.add(page);
      this.admitted.add(page);
    }
    if (pages.length) {
      // Charge attempts, including cancelled speculation. Fast invalidation
      // cannot turn bounded in-flight work into unbounded speculative traffic.
      this.prefetchByteTokens -= bytes;
      this.prefetchPageTokens -= pages.length;
      this.prefetchReservedBytes += bytes;
      this.prefetchIssued += pages.length;
      this.dispatchPages(pages, true);
    }
  }

  private dispatchPages(pages: Page[], speculative: boolean): void {
    const bySource = new Map<Source, Map<number, Page[]>>();
    const allBatchPages: Page[] = [];
    let totalItemIds = 0;
    for (const page of pages) {
      // For coalesced `groupedNtc` leaders, read the single shared MNTC item once via channel 0
      // and deliver retained leases to all 3 live peers [p0, p1, p2].
      const deliveryPages: Page[] = this.isGroupedNtcPage(page)
        ? (page.group!.pagesByOffset[page.localOffset]!.filter(
            (p): p is Page => p !== null && p.source.live && p.slot === VT_MISSING && !p.pending && !p.ready,
          ))
        : [page];
      if (deliveryPages.length === 0) continue;
      let byOwner = bySource.get(page.source);
      if (!byOwner) {
        byOwner = new Map();
        bySource.set(page.source, byOwner);
      }
      const ownerId = page.plan.owners[0]!;
      let list = byOwner.get(ownerId);
      if (!list) {
        list = [];
        byOwner.set(ownerId, list);
        totalItemIds++;
      }
      for (const dp of deliveryPages) {
        list.push(dp);
        allBatchPages.push(dp);
      }
    }
    if (allBatchPages.length === 0) return;
    const batch: Batch = {
      view: this.view,
      controller: new AbortController(),
      pages: allBatchPages,
      receiving: totalItemIds,
      remaining: allBatchPages.length,
      speculative,
    };
    this.batches.add(batch);
    for (const page of allBatchPages) {
      page.pending = batch;
    }
    const failed = (page: Page, error: unknown): void => {
      if (page.pending !== batch) return;
      const cancelled = batch.controller.signal.aborted;
      this.discard(page);
      if (!cancelled && page.source.live && ++page.attempts >= 3) this.fail(error);
    };
    for (const [batchSource, byOwner] of bySource) {
      const itemIds = [...byOwner.keys()];
      const sourcePages = [...byOwner.values()].flat();
      void batchSource.source
        .readPages(
          itemIds,
          {
            ready: (id, lease) => {
              batch.receiving--;
              const ownerPages = byOwner.get(id)!;
              let assigned = false;
              for (const page of ownerPages) {
                if (
                  page.pending !== batch ||
                  this.stopped ||
                  batch.controller.signal.aborted ||
                  !batchSource.live
                ) {
                  continue;
                }
                const pageLease = assigned ? lease.retain() : lease;
                assigned = true;
                page.ready = [pageLease];
                if (!this.admitted.has(page) && (this.limited || page.pool.free.length === 0)) {
                  this.discard(page);
                  continue;
                }
                this.receiptBytes += Math.round(page.plan.encodedBytes / ownerPages.length);
                if (batch.speculative) {
                  this.prefetchBytes += Math.round(page.plan.encodedBytes / ownerPages.length);
                }
                this.readyPages.add(page);
              }
              if (!assigned) {
                lease.close();
              }
            },
            failed: (id, error) => {
              batch.receiving--;
              for (const page of byOwner.get(id)!) {
                failed(page, error);
              }
            },
          },
          batch.controller.signal,
          speculative ? 2 : 1,
        )
        .catch((error: unknown) => {
          for (const page of sourcePages) {
            // Already delivered pages have independent ownership. A later
            // sibling failure cannot discard their ready/uploaded results.
            if (!page.ready) failed(page, error);
          }
          this.pumpDirty = true;
        });
    }
  }
  private isGroupedNtcPage(page: Page): boolean {
    if (!page.group?.groupedNtc) return false;
    const ownerId = page.plan.owners[0];
    if (ownerId === undefined) return false;
    const kind = page.source.source.directory.items[ownerId]?.kind;
    return kind === "ntc-guided-bc" || kind === "oprc-procedural-bc";
  }
  private hasMicroNtcSources(): boolean {
    for (const src of this.sources.values()) {
      if (src.live && src.group?.groupedNtc) return true;
    }
    return false;
  }
  private canEvict(page: Page): boolean {
    const cooldown = this.limited ? 12 : 24;
    if (this.observedView !== this.view) return false;
    const singleCold = (p: Page): boolean =>
      !p.pinned && !this.admitted.has(p) && p.lastUsed < this.observedFrame - cooldown;
    if (!singleCold(page)) return false;
    // Synchronized 3-plane LRU eviction for groupedNtc triples: never evict one plane while a sibling is warm/admitted.
    if (page.group?.groupedNtc) {
      const peers = page.group.pagesByOffset[page.localOffset];
      if (peers) {
        for (const peer of peers) {
          if (peer && peer.source.live && !singleCold(peer)) {
            return false;
          }
        }
      }
    }
    return true;
  }
  private discard(page: Page): void {
    if (page.slot === VT_MISSING && page.refs === 0 && this.prefetched.delete(page)) this.prefetchUnused++;
    this.predicted.delete(page);
    if (page.ready) {
      for (const lease of page.ready) {
        lease.close();
      }
      page.ready = undefined;
    }
    const batch = page.pending;
    page.pending = undefined;
    this.readyPages.delete(page);
    this.pumpDirty = true;
    if (batch && --batch.remaining === 0) {
      if (batch.receiving > 0) {
        batch.controller.abort();
      }
      this.batches.delete(batch);
    }
  }
  async release(source: ImageTextureSource, completion: Promise<void>): Promise<void> {
    const record = this.sources.get(source);
    if (!record) return;
    await this.retire(record, completion);
  }
  /** Waits for any cancelled/retiring sources to finish removing before a superseded publication retries. */
  async awaitPendingRetirements(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const record of this.sources.values()) {
      if (record.retirement !== null) {
        pending.push(record.retirement);
      }
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }
  private retire(record: Source, completion: Promise<void>): Promise<void> {
    if (record.retirement) {
      return record.retirement;
    }
    record.live = false;
    record.abort.abort();
    for (const batch of this.batches) {
      if (
        batch.pages.some((page) => page.source === record) &&
        !batch.pages.some((page) => page.pending === batch && page.source.live)
      ) {
        batch.controller.abort();
      }
    }
    // A hidden batch can still own a tail destination after publication aborts.
    // Settle the producer first, then fence its final queue prefix before reuse.
    const producerStopped =
      record.bootstrap?.then(
        () => undefined,
        () => undefined,
      ) ?? Promise.resolve();
    record.retirement = Promise.all([producerStopped, completion])
      .then(() => this.graphics.device.queue.onSubmittedWorkDone())
      .then(() => this.remove(record));
    void record.retirement.catch((error) => this.fail(error));
    return record.retirement;
  }
  /** Caller has already awaited the last consumer fence. Synchronous removal
   * permits immediate reacquisition without returning a retiring source. */
  releaseCompleted(source: ImageTextureSource): void {
    const record = this.sources.get(source);
    if (record) {
      this.remove(record);
    }
  }
  private remove(record: Source): void {
    if (this.sources.get(record.source) !== record) return;
    record.live = false;
    record.abort.abort();
    for (const batch of this.batches) {
      if (
        batch.pages.some((page) => page.source === record) &&
        !batch.pages.some((page) => page.pending === batch && page.source.live)
      ) {
        batch.controller.abort();
      }
    }
    for (const page of record.pages) {
      this.predicted.delete(page);
      if (this.prefetched.delete(page)) this.prefetchUnused++;
      if (page.pinned) {
        page.pool.pinned--;
      }
      this.desired.delete(page);
      this.primaryDemand.delete(page);
      this.queryDemand.delete(page);
      this.primaryWanted.delete(page);
      this.queryWanted.delete(page);
      page.primaryWantedFrame = -1;
      page.queryWantedFrame = -1;
      this.queryGrants.delete(page);
      this.lastQueryGrant.delete(page);
      this.admitted.delete(page);
      this.discard(page);
      this.resident.delete(page);
      if (page.slot !== VT_MISSING) {
        page.pool.owners.delete(page.slot);
        page.pool.free.push(page.slot);
      }
      if (page.reserved) {
        page.pool.free.push(page.reserved.slot);
        page.reserved = undefined;
      }
    }
    this.sources.delete(record.source);
    for (const route of record.routes.values()) for (const mip of route.mips) this.prediction.delete(mip);
    this.cpuBytes -= record.cpuBytes;
    this.routeBytes -= record.routes.size * 16;
    this.writeSnapshot();
    const group = record.group;
    if (group) {
      group.members[record.channel] = null;
      group.liveCount--;
      for (const page of record.pages) {
        const peers = group.pagesByOffset[page.localOffset]!;
        peers[record.channel] = null;
        this.tableShadow[page.id * 4 + record.channel] = VT_SLOT_MISSING;
        if (this.snapshot[page.id] === page) {
          this.snapshot[page.id] = peers.find((p) => p !== null) ?? undefined;
        }
        if (group.liveCount === 0) {
          this.tableShadow[page.id * 4 + 3] = 0;
        }
      }
      if (group.liveCount === 0) {
        this.allocator.free(group.allocation);
      }
    } else {
      this.allocator.free(record.allocation);
      for (const page of record.pages) {
        this.snapshot[page.id] = undefined;
        this.tableShadow[page.id * 4] = VT_SLOT_MISSING;
        this.tableShadow[page.id * 4 + 1] = VT_SLOT_MISSING;
        this.tableShadow[page.id * 4 + 2] = VT_SLOT_MISSING;
        this.tableShadow[page.id * 4 + 3] = 0;
      }
    }
  }
  private pool(format: GPUTextureFormat): Pool {
    const prior = this.pools.get(format);
    if (prior) return prior;
    const bytesPerLayer = VT_ATLAS_TILES ** 2 * atlasPageBytes(format);
    const category = (value: GPUTextureFormat) =>
      value === "bc4-r-unorm" || value === "r8unorm" || value === "r16unorm" ? "scalar" : value.endsWith("srgb") ? "color" : "linear";
    const group = category(format);
    const budget = group === "scalar"
      ? this.settings.scalarBytes
      : group === "color"
        ? this.settings.colorBytes
        : this.settings.linearBytes;
    let allocated = 0;
    for (const [otherFormat, pool] of this.pools) {
      if (category(otherFormat) === group) allocated += pool.bytes;
    }
    const remaining = Math.max(0, budget - allocated);
    // Dynamically weight linear formats (bc5-rg-unorm vs bc7-rgba-unorm) by staged page demand
    // so a single-format scene gets 100% of linearBytes and mixed scenes never starve normals or ORM.
    let share: number;
    if (group === "color") {
      share = remaining;
    } else if (group === "linear" && this.linearPoolDemandHint.size > 0) {
      const ownWeight = Math.max(1, this.linearPoolDemandHint.get(format) ?? 0);
      let otherWeight = 0;
      for (const [otherFormat, weight] of this.linearPoolDemandHint) {
        if (otherFormat !== format && category(otherFormat) === "linear" && !this.pools.has(otherFormat)) {
          otherWeight += weight;
        }
      }
      if (otherWeight === 0) {
        // Reserve a small progressive-loading cushion for the sibling linear format (bc5 vs bc7)
        // when this is the first linear pool created, so a later background refinement batch
        // introducing the other linear format never starves with 0 layers.
        const hasSiblingLinear = allocated > 0;
        const progressiveReserve =
          !hasSiblingLinear && remaining >= 4 * bytesPerLayer
            ? Math.min(2 * bytesPerLayer, Math.floor(remaining / 4))
            : 0;
        share = remaining - progressiveReserve;
      } else {
        const minReserve = Math.min(2 * bytesPerLayer, Math.floor(remaining / 2));
        const weighted = Math.round((remaining * ownWeight) / (ownWeight + otherWeight));
        share = Math.max(bytesPerLayer, Math.min(remaining - minReserve, weighted));
      }
    } else {
      share = Math.max(bytesPerLayer, Math.floor(budget / 2));
    }
    const maxBudgetLayers = Math.min(
      Math.floor(Math.min(share, remaining) / bytesPerLayer),
      this.graphics.device.limits.maxTextureArrayLayers,
    );
    const hinted = this.poolDemandHint.get(format);
    const hintedCap =
      hinted !== undefined
        ? Math.max(
            2,
            Math.ceil((hinted.sources + Math.min(hinted.totalPages, 1536)) / 256) + 1,
          )
        : maxBudgetLayers;
    const layers = Math.min(maxBudgetLayers, hintedCap);
    if (layers < 1) throw new RangeError("VT physical format budget cannot hold one atlas layer");
    const texture = this.graphics.device.createTexture({
      label: `VT/${format} atlas`,
      size: [VT_ATLAS_SIZE, VT_ATLAS_SIZE, layers],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
        (portableAtlas(format) ? GPUTextureUsage.RENDER_ATTACHMENT : 0),
    });
    const capacity = layers * 256;
    const pool: Pool = {
      texture,
      view: texture.createView({ dimension: "2d-array" }),
      free: Array.from({ length: capacity }, (_, i) => capacity - i - 1),
      generations: new Uint32Array(capacity),
      owners: new Map(),
      bytes: bytesPerLayer * layers,
      pinned: 0,
    };
    this.pools.set(format, pool);
    this.account(texture, pool.bytes);
    return pool;
  }
  private nextGeneration(pool: Pool, slot: number): number {
    const value = (pool.generations[slot]! % 2047) + 1;
    pool.generations[slot] = value;
    return value;
  }
  private staging(command: GPUCommandContext, size: number, portable = false): GPUBuffer {
    const maxSingleBuffer = Math.max(256 * 1024, this.settings.uploadBytes);
    const maxLiveStaging = Math.max(16 * 1024 ** 2, this.settings.uploadBytes * 2);
    if (this.stagingBytes + size > maxLiveStaging ||
        size > Math.min(maxSingleBuffer, this.graphics.device.limits.maxBufferSize)) {
      throw new RangeError("VT upload staging exceeds its live/single-copy budget");
    }
    const buffer = this.graphics.device.createBuffer({
      label: "VT/transaction staging",
      size,
      usage: GPUBufferUsage.COPY_SRC | (portable ? GPUBufferUsage.STORAGE : 0),
      mappedAtCreation: true,
    });
    const accounting = this.graphics.resource_accounting?.created(
      {
        kind: "buffer",
        category: "transient",
        owner: "VirtualTextureResidency/upload",
        bytes: size,
        label: buffer.label,
      },
      buffer,
    );
    this.stagingBytes += size;
    this.stagingPeak = Math.max(this.stagingPeak, this.stagingBytes);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.stagingBytes -= size;
      buffer.destroy();
      if (accounting) {
        this.graphics.resource_accounting?.destroyed(accounting);
      }
    };
    command.onAborted.addOne(release);
    command.onFinished.addOne(() => {
      void command.gpuDone.then(release, release);
    });
    return buffer;
  }
  private effectiveSlotGen(
    page: Page,
    overrides?: ReadonlyMap<Page, { slot: number; generation: number }>,
  ): { slot: number; generation: number } {
    const own = overrides?.get(page);
    if (own) return own;
    if (page.slot !== VT_MISSING) return { slot: page.slot, generation: page.generation };
    return { slot: page.bootstrapSlot, generation: page.bootstrapGeneration };
  }
  private desiredChannelAtOrCoarser(
    page: Page,
    minLevel: number,
    overrides?: ReadonlyMap<Page, { slot: number; generation: number }>,
  ): { slot: number; level: number; straddle: boolean; generation: number } | null {
    if (minLevel <= page.level) {
      const own = this.effectiveSlotGen(page, overrides);
      if (own.slot !== VT_MISSING) {
        return { slot: own.slot, level: page.level, straddle: false, generation: own.generation };
      }
    }
    const startIdx = Math.max(0, minLevel - page.level - 1);
    for (let i = startIdx; i < page.parentLevels.length; i++) {
      const levelPages = page.parentLevels[i]!;
      let residentCount = 0;
      let residentParent: Page | undefined;
      for (const parent of levelPages) {
        if (this.effectiveSlotGen(parent, overrides).slot !== VT_MISSING) {
          residentCount++;
          residentParent = parent;
        }
      }
      if (residentCount === 0) {
        continue;
      }
      const level = page.level + 1 + i;
      if (levelPages.length === 1 && residentParent) {
        const eff = this.effectiveSlotGen(residentParent, overrides);
        return { slot: eff.slot, level, straddle: false, generation: eff.generation };
      }
      const tail = page.tailPage;
      if (tail) {
        const tailEff = this.effectiveSlotGen(tail, overrides);
        if (tailEff.slot !== VT_MISSING) {
          return { slot: tailEff.slot, level: tail.level, straddle: true, generation: tailEff.generation };
        }
      }
      return null;
    }
    return null;
  }
  private packTableMeta(level: number, straddle: boolean, generation: number): number {
    return (((generation & 0x7ff) << 5) | (straddle ? 16 : 0) | (level & 0xf)) & 0xffff;
  }
  private desiredTableEntry(
    page: Page,
    overrides?: ReadonlyMap<Page, { slot: number; generation: number }>,
  ): readonly [number, number, number, number] {
    if (page.group === null) {
      const entry = this.desiredChannelAtOrCoarser(page, page.level, overrides);
      if (!entry) return [VT_SLOT_MISSING, VT_SLOT_MISSING, VT_SLOT_MISSING, 0];
      return [
        entry.slot & 0xffff,
        VT_SLOT_MISSING,
        VT_SLOT_MISSING,
        this.packTableMeta(entry.level, entry.straddle, entry.generation),
      ];
    }
    const peers = page.group.pagesByOffset[page.localOffset]!;
    const livePeers: Page[] = [];
    for (const peer of peers) {
      if (peer && peer.source.live) livePeers.push(peer);
    }
    if (livePeers.length === 0) {
      return [VT_SLOT_MISSING, VT_SLOT_MISSING, VT_SLOT_MISSING, 0];
    }
    let commonLevel = page.level;
    let anyStraddle = false;
    for (const peer of livePeers) {
      const best = this.desiredChannelAtOrCoarser(peer, page.level, overrides);
      if (!best) return [VT_SLOT_MISSING, VT_SLOT_MISSING, VT_SLOT_MISSING, 0];
      if (best.level > commonLevel) commonLevel = best.level;
      if (best.straddle) anyStraddle = true;
    }
    const slots: [number, number, number] = [VT_SLOT_MISSING, VT_SLOT_MISSING, VT_SLOT_MISSING];
    let minGen = 2047;
    if (anyStraddle) {
      const tailLevel = livePeers[0]!.tailPage?.level ?? commonLevel;
      commonLevel = tailLevel;
      for (const peer of livePeers) {
        const tail = peer.tailPage ?? peer;
        const eff = this.effectiveSlotGen(tail, overrides);
        if (eff.slot === VT_MISSING) return [VT_SLOT_MISSING, VT_SLOT_MISSING, VT_SLOT_MISSING, 0];
        slots[peer.channel] = eff.slot & 0xffff;
        if (eff.generation > 0) minGen = Math.min(minGen, eff.generation);
      }
      return [slots[0], slots[1], slots[2], this.packTableMeta(commonLevel, true, Math.max(1, minGen))];
    }
    let resolvedLevel = commonLevel;
    for (let pass = 0; pass < 2; pass++) {
      let escalated = false;
      let straddled = false;
      slots[0] = VT_SLOT_MISSING;
      slots[1] = VT_SLOT_MISSING;
      slots[2] = VT_SLOT_MISSING;
      minGen = 2047;
      for (const peer of livePeers) {
        const res = this.desiredChannelAtOrCoarser(peer, resolvedLevel, overrides);
        if (!res) return [VT_SLOT_MISSING, VT_SLOT_MISSING, VT_SLOT_MISSING, 0];
        if (res.straddle) {
          straddled = true;
          resolvedLevel = peer.tailPage?.level ?? res.level;
          escalated = true;
          break;
        }
        if (res.level > resolvedLevel) {
          resolvedLevel = res.level;
          escalated = true;
          break;
        }
        slots[peer.channel] = res.slot & 0xffff;
        if (res.generation > 0) minGen = Math.min(minGen, res.generation);
      }
      if (!escalated) {
        return [slots[0], slots[1], slots[2], this.packTableMeta(resolvedLevel, false, Math.max(1, minGen))];
      }
      if (straddled) {
        slots[0] = VT_SLOT_MISSING;
        slots[1] = VT_SLOT_MISSING;
        slots[2] = VT_SLOT_MISSING;
        minGen = 2047;
        for (const peer of livePeers) {
          const tail = peer.tailPage ?? peer;
          const eff = this.effectiveSlotGen(tail, overrides);
          if (eff.slot === VT_MISSING) return [VT_SLOT_MISSING, VT_SLOT_MISSING, VT_SLOT_MISSING, 0];
          slots[peer.channel] = eff.slot & 0xffff;
          if (eff.generation > 0) minGen = Math.min(minGen, eff.generation);
        }
        return [slots[0], slots[1], slots[2], this.packTableMeta(resolvedLevel, true, Math.max(1, minGen))];
      }
    }
    return [slots[0], slots[1], slots[2], this.packTableMeta(resolvedLevel, false, Math.max(1, minGen))];
  }
  private collectMappingChanges(
    roots: readonly Page[],
    overrides?: ReadonlyMap<Page, { slot: number; generation: number }>,
  ): Array<{ id: number; o0: number; o1: number; o2: number; o3: number }> {
    const rootIds = new Set<number>();
    const visitedIds = new Set<number>();
    const queue: Page[] = [];
    for (const root of roots) {
      rootIds.add(root.id);
      if (!visitedIds.has(root.id)) {
        visitedIds.add(root.id);
        queue.push(root);
      }
    }
    const changes: Array<{
      id: number;
      o0: number;
      o1: number;
      o2: number;
      o3: number;
    }> = [];
    for (let head = 0; head < queue.length; head++) {
      const page = queue[head]!;
      if (!rootIds.has(page.id)) {
        if (page.group === null) {
          if (this.effectiveSlotGen(page, overrides).slot !== VT_MISSING) {
            continue;
          }
        } else {
          const peers = page.group.pagesByOffset[page.localOffset]!;
          let allOwnResident = true;
          for (const peer of peers) {
            if (peer && peer.source.live && this.effectiveSlotGen(peer, overrides).slot === VT_MISSING) {
              allOwnResident = false;
              break;
            }
          }
          if (allOwnResident) {
            continue;
          }
        }
      }
      const [n0, n1, n2, n3] = this.desiredTableEntry(page, overrides);
      const wordAt = page.id * 4;
      const o0 = this.tableShadow[wordAt]!;
      const o1 = this.tableShadow[wordAt + 1]!;
      const o2 = this.tableShadow[wordAt + 2]!;
      const o3 = this.tableShadow[wordAt + 3]!;
      if (n0 !== o0 || n1 !== o1 || n2 !== o2 || n3 !== o3) {
        changes.push({ id: page.id, o0, o1, o2, o3 });
        this.tableShadow[wordAt] = n0;
        this.tableShadow[wordAt + 1] = n1;
        this.tableShadow[wordAt + 2] = n2;
        this.tableShadow[wordAt + 3] = n3;
      }
      for (const child of page.directChildren) {
        if (!visitedIds.has(child.id)) {
          visitedIds.add(child.id);
          queue.push(child);
        }
      }
    }
    return changes;
  }
  private flushImmediateMappings(roots: readonly Page[]): void {
    const changes = this.collectMappingChanges(roots);
    if (changes.length === 0) {
      return;
    }
    changes.sort((a, b) => a.id - b.id);
    const spans: Array<{ row: number; col: number; width: number }> = [];
    for (const change of changes) {
      const row = Math.floor(change.id / VT_TABLE_WIDTH);
      const col = change.id % VT_TABLE_WIDTH;
      const last = spans.at(-1);
      if (last && last.row === row && col - (last.col + last.width) <= 32) {
        last.width = col + 1 - last.col;
      } else {
        spans.push({ row, col, width: 1 });
      }
    }
    for (const span of spans) {
      const srcAt = (span.row * VT_TABLE_WIDTH + span.col) * 4;
      const slice = this.tableShadow.slice(srcAt, srcAt + span.width * 4);
      this.graphics.device.queue.writeTexture(
        { texture: this.table, origin: [span.col, span.row, 0] },
        slice,
        { bytesPerRow: span.width * 8, rowsPerImage: 1 },
        [span.width, 1, 1],
      );
    }
  }
  private propagateMappings(
    roots: readonly Page[],
    command: GPUCommandContext,
    overrides?: ReadonlyMap<Page, { slot: number; generation: number }>,
  ): void {
    const changes = this.collectMappingChanges(roots, overrides);
    if (changes.length === 0) {
      return;
    }
    command.onAborted.addOne(() => {
      for (const change of changes) {
        const at = change.id * 4;
        this.tableShadow[at] = change.o0;
        this.tableShadow[at + 1] = change.o1;
        this.tableShadow[at + 2] = change.o2;
        this.tableShadow[at + 3] = change.o3;
      }
    });
    changes.sort((a, b) => a.id - b.id);
    const spans: Array<{ row: number; col: number; width: number; pitch: number }> = [];
    for (const change of changes) {
      const row = Math.floor(change.id / VT_TABLE_WIDTH);
      const col = change.id % VT_TABLE_WIDTH;
      const last = spans.at(-1);
      if (last && last.row === row && col - (last.col + last.width) <= 32) {
        last.width = col + 1 - last.col;
        last.pitch = Math.ceil((last.width * 8) / 256) * 256;
      } else {
        spans.push({ row, col, width: 1, pitch: 256 });
      }
    }
    const maxBufferBytes = Math.max(256 * 1024, this.settings.uploadBytes);
    for (let start = 0; start < spans.length;) {
      let end = start;
      let chunkBytes = 0;
      while (end < spans.length && chunkBytes + spans[end]!.pitch <= maxBufferBytes) {
        chunkBytes += spans[end]!.pitch;
        end++;
      }
      const buffer = this.staging(command, chunkBytes);
      const words = new Uint16Array(buffer.getMappedRange());
      let offset = 0;
      for (let i = start; i < end; i++) {
        const span = spans[i]!;
        const srcAt = (span.row * VT_TABLE_WIDTH + span.col) * 4;
        words.set(this.tableShadow.subarray(srcAt, srcAt + span.width * 4), offset / 2);
        offset += span.pitch;
      }
      buffer.unmap();
      offset = 0;
      for (let i = start; i < end; i++) {
        const span = spans[i]!;
        command.copyBufferToTexture(
          { buffer, offset, bytesPerRow: span.pitch, rowsPerImage: 1 },
          { texture: this.table, origin: [span.col, span.row, 0] },
          [span.width, 1, 1],
        );
        offset += span.pitch;
      }
      start = end;
    }
  }
  private invalidateRange(first: number, count: number, command: GPUCommandContext): void {
    const saved = this.tableShadow.slice(first * 4, (first + count) * 4);
    for (let i = first; i < first + count; i++) {
      this.tableShadow[i * 4] = VT_SLOT_MISSING;
      this.tableShadow[i * 4 + 1] = VT_SLOT_MISSING;
      this.tableShadow[i * 4 + 2] = VT_SLOT_MISSING;
      this.tableShadow[i * 4 + 3] = 0;
    }
    command.onAborted.addOne(() => {
      this.tableShadow.set(saved, first * 4);
    });
    let page = first;
    const end = first + count;
    // Full rows batch up to 256KiB. Reused IDs cannot observe an old slot;
    // validity is cleared in the same ordered scene transaction as new tails.
    while (page < end) {
      const x = page % VT_TABLE_WIDTH;
      const width = Math.min(end - page, VT_TABLE_WIDTH - x);
      const rows =
        x === 0 && width === VT_TABLE_WIDTH ? Math.min(32, Math.floor((end - page) / VT_TABLE_WIDTH)) : 1;
      const pitch = Math.ceil((width * 8) / 256) * 256;
      const buffer = this.staging(command, pitch * rows);
      const words = new Uint16Array(buffer.getMappedRange());
      for (let y = 0; y < rows; y++) {
        const rowBase = (y * pitch) / 2;
        for (let column = 0; column < width; column++) {
          const at = rowBase + column * 4;
          words[at] = VT_SLOT_MISSING;
          words[at + 1] = VT_SLOT_MISSING;
          words[at + 2] = VT_SLOT_MISSING;
          words[at + 3] = 0;
        }
      }
      buffer.unmap();
      command.copyBufferToTexture(
        { buffer, bytesPerRow: pitch, rowsPerImage: rows },
        { texture: this.table, origin: [x, Math.floor(page / VT_TABLE_WIDTH), 0] },
        [width, rows, 1],
      );
      page += width * rows;
    }
  }
  private destination(page: Page, slot: number) {
    const slotsPerLayer = VT_ATLAS_TILES ** 2;
    return {
      texture: page.pool.texture,
      layer: Math.floor(slot / slotsPerLayer),
      x: (slot % VT_ATLAS_TILES) * VT_TILE_SIZE,
      y: Math.floor((slot % slotsPerLayer) / VT_ATLAS_TILES) * VT_TILE_SIZE,
    };
  }
  state() {
    let pending = 0;
    for (const page of this.desired) {
      if (page.slot === VT_MISSING) {
        pending++;
      }
    }
    const feedback = this.feedback.evidence();
    return {
      frame: this.observedFrame,
      complete:
        this.observedView === this.view &&
        this.observedFrame > this.lastPublication &&
        this.observedFrame > feedback.lastGapFrame &&
        pending === 0 &&
        !this.failure &&
        feedback.overflows === feedback.recoveries,
      pending,
      limited: this.limited,
      error: this.failure,
      residencyRevision: this.residencyRevision,
    };
  }
  evidence() {
    let residentBytes = 0;
    let pinnedBytes = 0;
    for (const page of this.resident) {
      const bytes = atlasPageBytes(page.pool.texture.format);
      residentBytes += bytes;
      if (page.pinned) {
        pinnedBytes += bytes;
      }
    }
    return {
      ...this.state(),
      sources: this.sources.size,
      pages: [...this.sources.values()].reduce((sum, src) => sum + (src.live ? src.pages.length : 0), 0),
      resident: this.resident.size,
      pinned: [...this.resident].filter((page) => page.pinned).length,
      residentBytes,
      pinnedBytes,
      routeBytes: this.routeBytes,
      allocatedBytes:
        VT_PAGE_CAPACITY * 8 +
        [...this.pools.values()].reduce((n, p) => n + p.bytes, 0) +
        this.feedback.evidence().allocatedBytes +
        (this.queryFeedback?.evidence().allocatedBytes ?? 0),
      stagingBytes: this.stagingBytes,
      cpuMetadataAdmissionBytes: this.cpuBytes,
      stagingPeakBytes: this.stagingPeak,
      uploadBytes: this.uploadedBytes,
      physicalCopyBytes: this.physicalCopyBytes,
      evictions: this.evictions,
      reloads: this.reloads,
      rescued: this.rescued,
      demandReconciliations: this.demandReconciliations,
      unchangedFeedbacks: this.unchangedFeedbacks,
      prefetch: {
        issued: this.prefetchIssued,
        useful: this.prefetchUseful,
        late: this.prefetchLate,
        unused: this.prefetchUnused,
        retained: this.prefetched.size,
        encodedBytes: this.prefetchBytes,
        reservedEncodedBytes: this.prefetchReservedBytes,
        candidates: this.predicted.size,
      },
      demand: this.lastDemand,
      receiptBytes: this.receiptBytes,
      microNtc: {
        batches: this.microNtcBatches,
        tiles: this.microNtcTiles,
        pages: this.microNtcPages,
        singleKernelActive: this.hasMicroNtcSources(),
      },
      provider: this.sources.values().next().value?.source.evidence() ?? null,
      feedback: this.feedback.evidence(),
      queryFeedback: this.queryFeedback?.evidence() ?? null,
    };
  }
  private fail(error: unknown): void {
    this.failure ??= error instanceof Error ? error.message : String(error);
  }
  destroy(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.setDebugInspection(false);
    for (const record of this.sources.values()) {
      record.live = false;
      record.abort.abort();
    }
    for (const batch of this.batches) {
      batch.controller.abort();
      for (const page of batch.pages) this.discard(page);
    }
    this.batches.clear();
    this.table.destroy();
    this.feedback.destroy();
    this.queryFeedback?.destroy();
    this.queryFeedbackCommand = null;
    this.queryFeedbackBuffer = null;
    this.mappingCandidate = null;
    this.primaryDemand.clear();
    this.queryDemand.clear();
    this.primaryWanted.clear();
    this.queryWanted.clear();
    this.prediction.clear();
    this.predicted.clear();
    this.prefetched.clear();
    this.queryGrants.clear();
    this.lastQueryGrant.clear();
    for (const pool of this.pools.values()) pool.texture.destroy();
    for (const handle of this.accounting) {
      this.graphics.resource_accounting?.destroyed(handle);
    }
    this.accounting.length = 0;
    this.sources.clear();
    this.pools.clear();
    this.snapshot = [];
    this.admitted.clear();
    this.readyPages.clear();
    this.resident.clear();
    this.desired.clear();
    this.cpuBytes = 0;
    this.routeBytes = 0;
  }
}
