// GI P2-2: GPU-resident mesh SDF of the GI world (docs/design/eengine-gi-2026-11.md).
//
// Owns the brick atlas (3D r8unorm, filterable, upload-only), the asset record table, the dense
// brick lookup, the SDF instance records and the instance grid. Planning is GiSdfLayout.ts.
//
// Lifetime contract:
//   - prepare() is the background step (single-flight): opens Product SDF sources, captures the
//     instances, plans residency against a snapshot of the atlas and reads the admitted bricks.
//   - encode() runs on the frame command, after the previous frame's submission. It applies a
//     prepared plan, uploads at most `uploadBricksPerFrame` bricks with queue.writeTexture and
//     republishes the tables. A mip becomes visible in the tables only once all its bricks are
//     uploaded, and an evicted mip leaves the tables in the same frame its slots are reused:
//     queue writes land between the previous submission and this frame's command, so no GPU
//     work ever reads a slot through a table that does not own it.

import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryMeshSdfSourceV1 } from "../../assets/geometry-product/GeometryMeshSdfSourceV1.js";
import { meshSdfBrickBytesV1 } from "../../assets/geometry-product/GeometryMeshSdfSourceV1.js";
import { MESH_SDF_BRICK_BRIXELS_V1, MESH_SDF_BRICKS_PER_PAGE_V1 } from "../../assets/MeshSdfFormatV1.js";
import { writeGpuTexture } from "../../gpu/GpuQueueEvidence.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import {
  GI_SDF_ASSET_RECORD_BYTES,
  GI_SDF_DEFAULT_ATLAS,
  GI_SDF_INSTANCE_RECORD_BYTES,
  buildGiSdfInstanceGrid,
  encodeGiSdfInstances,
  encodeGiSdfTables,
  giSdfAssetMipKey,
  giSdfAtlasCapacity,
  giSdfDemands,
  giSdfSceneInstances,
  giSdfSlotTexel,
  packGiSdfUploadRuns,
  planGiSdfResidency,
  type GiSdfAssetInput,
  type GiSdfAtlasLayout,
  type GiSdfDemand,
  type GiSdfInstanceGrid,
  type GiSdfInstanceInput,
  type GiSdfPublishedMip,
  type GiSdfWorldGeometry
} from "./GiSdfLayout.js";

/** Host copy of one table publication. */
export interface GiSdfPublication {
  readonly revision: number;
  readonly assets: readonly GiSdfAssetInput[];
  readonly instances: readonly GiSdfInstanceInput[];
  /** Origins the instance grid was built for: the composed clipmap's windows. */
  readonly geometry: GiSdfWorldGeometry;
  readonly grid: GiSdfInstanceGrid;
  /** Usable mips (bits 0..2) of each asset in this publication. */
  readonly assetMipMasks: Uint8Array;
}

export interface GiSdfWorldSettings {
  readonly atlas: GiSdfAtlasLayout;
  /** u32 entries of the dense brick lookup (all published mips together). */
  readonly maxLookupEntries: number;
  readonly maxInstances: number;
  readonly maxGridEntries: number;
  readonly uploadBricksPerFrame: number;
  /** Buffer bytes of the owner (the atlas texture is accounted separately). */
  readonly maxBufferBytes: number;
}

export const GI_SDF_WORLD_DEFAULTS: GiSdfWorldSettings = Object.freeze({
  atlas: GI_SDF_DEFAULT_ATLAS,
  maxLookupEntries: 4 * 1024 * 1024,
  maxInstances: 262144,
  maxGridEntries: 1024 * 1024,
  uploadBricksPerFrame: 2048,
  maxBufferBytes: 96 * 1024 ** 2
});

/** One Geometry Product of the scene, as the GI world sees it (VirtualGeometryResidency). */
export interface GiSdfWorldProduct {
  /** Stable identity (ProductID and revision); a new identity is a new SDF source. */
  readonly key: string;
  readonly productTableSlot: number;
  readonly assetReferenceBegin: number;
  readonly assetCount: number;
  openMeshSdf(signal?: AbortSignal): Promise<GeometryMeshSdfSourceV1 | null>;
}

export interface GiSdfWorldPrepareInput {
  readonly products: readonly GiSdfWorldProduct[];
  /** GpuScene CPU instance records (GpuInstanceAbi layout) and their count. */
  readonly records: DataView;
  readonly recordCount: number;
  readonly geometry: GiSdfWorldGeometry;
  readonly signal?: AbortSignal;
}

export interface GiSdfWorldBindings {
  readonly atlas: GPUTextureView;
  readonly assets: GPUBuffer;
  readonly lookup: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly gridOffsets: GPUBuffer;
  readonly gridInstances: GPUBuffer;
  readonly assetCount: number;
  readonly instanceCount: number;
  /** Increments on every table publication. */
  readonly revision: number;
}

export interface GiSdfWorldEvidence {
  readonly products: number;
  readonly productsWithoutSdf: number;
  readonly assets: number;
  readonly instances: number;
  readonly unmappedInstances: number;
  readonly demandedMips: number;
  readonly residentMips: number;
  readonly publishedMips: number;
  readonly missingMips: number;
  readonly lookupOverflowMips: number;
  readonly residentBricks: number;
  readonly pendingUploadBricks: number;
  readonly uploadedBricks: number;
  readonly uploadedBytes: number;
  readonly evictedMips: number;
  readonly lookupEntries: number;
  readonly gridEntries: number;
  readonly plans: number;
  readonly stalePlans: number;
  readonly atlasBytes: number;
  readonly bufferBytes: number;
}

interface ResidentMip {
  readonly asset: string;
  readonly mip: number;
  readonly slots: Uint32Array;
  pendingBricks: number;
}

interface PreparedPlan {
  readonly baseRevision: number;
  readonly assets: readonly GiSdfAssetInput[];
  readonly instances: readonly GiSdfInstanceInput[];
  readonly geometry: GiSdfWorldGeometry;
  readonly demands: readonly GiSdfDemand[];
  readonly evict: readonly string[];
  readonly admit: readonly {
    readonly key: string;
    readonly asset: string;
    readonly mip: number;
    readonly slots: Uint32Array;
    readonly bricks: readonly Uint8Array[];
  }[];
  readonly missing: number;
  readonly unmapped: number;
  readonly productsWithoutSdf: number;
}

interface TableBuffer {
  buffer: GPUBuffer;
  readonly label: string;
}

const BUFFER_USAGE = 0x80 /* STORAGE */ | 0x08 /* COPY_DST */ | 0x04; /* COPY_SRC (evidence readback) */

export class GiSdfWorld extends GiGpuOwner {
  readonly settings: GiSdfWorldSettings;
  readonly atlas: GPUTexture;
  readonly #atlasView: GPUTextureView;
  readonly #atlasHandle: ResourceHandle | undefined;
  readonly #sources = new Map<string, Promise<GeometryMeshSdfSourceV1 | null>>();
  /** Settled sources by Product key; a Product whose source is still open is planned without SDF. */
  readonly #resolved = new Map<string, GeometryMeshSdfSourceV1 | null>();
  #sourcesChanged = false;
  #sourceFailure: unknown;
  readonly #resident = new Map<string, ResidentMip>();
  #revision = 0;
  #tablesRevision = 0;
  #preparing = false;
  #plan: PreparedPlan | null = null;
  #current: PreparedPlan | null = null;
  #uploadQueue: { readonly key: string; readonly slot: number; readonly bytes: Uint8Array }[] = [];
  #tablesDirty = false;
  readonly #tables = new Map<string, TableBuffer>();
  #assetCount = 0;
  #instanceCount = 0;
  #published = false;
  #evidence = {
    publishedMips: 0,
    lookupOverflowMips: 0,
    uploadedBricks: 0,
    uploadedBytes: 0,
    evictedMips: 0,
    lookupEntries: 0,
    gridEntries: 0,
    plans: 0,
    stalePlans: 0
  };

  constructor(
    device: GPUDevice,
    settings: Partial<GiSdfWorldSettings> = {},
    accounting?: ResourceAccounting
  ) {
    const value = Object.freeze({ ...GI_SDF_WORLD_DEFAULTS, ...settings });
    for (const key of [
      "maxLookupEntries",
      "maxInstances",
      "maxGridEntries",
      "uploadBricksPerFrame",
      "maxBufferBytes"
    ] as const)
      if (!Number.isSafeInteger(value[key]) || value[key] < 1)
        throw new RangeError(`GI SDF ${key} must be a positive integer`);
    const limit = device.limits.maxTextureDimension3D;
    if (
      value.atlas.bricks.some(
        (count) => !Number.isSafeInteger(count) || count < 1 || count * MESH_SDF_BRICK_BRIXELS_V1 > limit
      )
    )
      throw new RangeError(`GI SDF atlas exceeds maxTextureDimension3D=${limit}`);
    super(device, "GI/sdf", value.maxBufferBytes, accounting);
    this.settings = value;
    const size = value.atlas.bricks.map((count) => count * MESH_SDF_BRICK_BRIXELS_V1) as [
      number,
      number,
      number
    ];
    this.atlas = device.createTexture({
      label: "GI/sdf/atlas",
      dimension: "3d",
      format: "r8unorm",
      size,
      // COPY_SRC lets oracles read the atlas back; production never reads it on the CPU.
      usage: 0x04 /* TEXTURE_BINDING */ | 0x02 /* COPY_DST */ | 0x01 /* COPY_SRC */
    });
    this.#atlasView = this.atlas.createView({ dimension: "3d" });
    const atlasBytes = size[0] * size[1] * size[2];
    this.#atlasHandle = accounting?.created(
      { kind: "texture", owner: "GI/sdf", category: "resident", bytes: atlasBytes, label: "GI/sdf/atlas" },
      this.atlas
    );
    this.releases.push(() => {
      this.atlas.destroy();
      if (this.#atlasHandle !== undefined) accounting!.destroyed(this.#atlasHandle);
    });
  }

  /** Whether a prepare() result is waiting for the next encode(). */
  get hasPreparedPlan(): boolean {
    return this.#plan !== null;
  }

  /** Assets and instances of the plan waiting for encode() (GI P3-S1: card admission). */
  get preparedPlanInput(): { readonly assets: readonly GiSdfAssetInput[]; readonly instances: readonly GiSdfInstanceInput[] } | null {
    const plan = this.#plan;
    return plan === null ? null : { assets: plan.assets, instances: plan.instances };
  }

  /** A Product SDF settled since the last plan: planning again adds it. */
  get sourcesChanged(): boolean {
    return this.#sourcesChanged;
  }

  /** Products whose SDF is still being produced (for example by the Web Worker stage). */
  get pendingSources(): number {
    let pending = 0;
    for (const key of this.#sources.keys()) if (!this.#resolved.has(key)) pending++;
    return pending;
  }

  /**
   * Background step. Returns false when another prepare is in flight or a prepared plan still
   * waits for encode(); true when a new plan is ready.
   */
  async prepare(input: GiSdfWorldPrepareInput): Promise<boolean> {
    if (!this.valid) throw new Error("GI SDF world is unavailable");
    if (this.#preparing || this.#plan !== null) return false;
    this.#preparing = true;
    try {
      input.signal?.throwIfAborted();
      if (this.#sourceFailure !== undefined) {
        const failure = this.#sourceFailure;
        this.#sourceFailure = undefined;
        throw failure;
      }
      this.#sourcesChanged = false;
      const baseRevision = this.#revision;
      // Snapshot the slot state this plan is computed against.
      const snapshot = new Map<string, Uint32Array>();
      for (const [key, mip] of this.#resident) snapshot.set(key, mip.slots);
      const assets: GiSdfAssetInput[] = [];
      const sources = new Map<string, GeometryMeshSdfSourceV1>();
      let productsWithoutSdf = 0;
      const sceneProducts = [];
      for (const product of input.products) {
        if (!this.#sources.has(product.key)) {
          // Never awaited here: an SDF produced after the descriptor (Web Worker stage)
          // joins a later plan, so the clipmap starts with the SDFs already available.
          const pending = product.openMeshSdf();
          this.#sources.set(product.key, pending);
          pending.then(
            (source) => {
              if (this.#sources.get(product.key) !== pending) return;
              this.#resolved.set(product.key, source);
              this.#sourcesChanged = true;
            },
            (error: unknown) => {
              if (this.#sources.get(product.key) !== pending) return;
              this.#sources.delete(product.key);
              this.#sourceFailure = error;
              this.#sourcesChanged = true;
            }
          );
          // Already settled sources (offline packs, Releases) join this plan.
          await Promise.race([
            pending.then(
              () => undefined,
              () => undefined
            ),
            new Promise<void>((resolve) => setTimeout(resolve, 0))
          ]);
        }
        const source = this.#resolved.get(product.key);
        const assetIndices = new Array<number>(product.assetCount).fill(-1);
        if (source === undefined || source === null) productsWithoutSdf++;
        else {
          if (source.section.assets.length !== product.assetCount)
            throw new Error(`GI SDF source of ${product.key} does not cover its Product assets`);
          for (let asset = 0; asset < product.assetCount; asset++) {
            const key = `${product.key}/${asset}`;
            sources.set(key, source);
            assetIndices[asset] = assets.length;
            assets.push(Object.freeze({ key, section: source.section, asset }));
          }
        }
        sceneProducts.push({
          productTableSlot: product.productTableSlot,
          assetReferenceBegin: product.assetReferenceBegin,
          assetCount: product.assetCount,
          assetIndices
        });
      }
      const { instances, unmapped } = giSdfSceneInstances(input.records, input.recordCount, sceneProducts);
      if (instances.length > this.settings.maxInstances)
        throw new RangeError(`GI SDF instances exceed maxInstances=${this.settings.maxInstances}`);
      const demands = giSdfDemands(assets, instances, input.geometry);
      const residency = planGiSdfResidency(
        { capacity: giSdfAtlasCapacity(this.settings.atlas), resident: snapshot },
        demands
      );
      // Read the bricks of every admitted mip, page by page, before anything becomes visible.
      const admit = [];
      const pageCache = new Map<string, Promise<Uint8Array>>();
      for (const { demand, slots } of residency.admit) {
        const assetInput = assets[demand.asset]!;
        const source = sources.get(assetInput.key)!;
        const first = assetInput.section.assets[assetInput.asset]!.firstBrick[demand.mip]!;
        const bricks: Uint8Array[] = [];
        for (let local = 0; local < slots.length; local++) {
          const brick = first + local;
          const page = Math.floor(brick / MESH_SDF_BRICKS_PER_PAGE_V1);
          const pageKey = `${assetInput.key.slice(0, assetInput.key.lastIndexOf("/"))}:${page}`;
          let bytes = pageCache.get(pageKey);
          if (bytes === undefined) {
            bytes = source.readPage(page, input.signal);
            pageCache.set(pageKey, bytes);
          }
          bricks.push(meshSdfBrickBytesV1(await bytes, brick).slice());
        }
        input.signal?.throwIfAborted();
        admit.push(Object.freeze({ key: demand.key, asset: assetInput.key, mip: demand.mip, slots, bricks }));
      }
      this.#plan = Object.freeze({
        baseRevision,
        assets: Object.freeze(assets),
        instances: Object.freeze(instances),
        geometry: input.geometry,
        demands: Object.freeze(demands),
        evict: residency.evict,
        admit: Object.freeze(admit),
        missing: residency.missing.length,
        unmapped,
        productsWithoutSdf
      });
      this.#evidence.plans++;
      return true;
    } finally {
      this.#preparing = false;
    }
  }

  /** Forgets cached SDF sources of Products that left the scene. */
  retainProducts(keys: Iterable<string>): void {
    const live = new Set(keys);
    for (const key of [...this.#sources.keys()])
      if (!live.has(key)) {
        this.#sources.delete(key);
        this.#resolved.delete(key);
      }
  }

  /** Frame step: applies a prepared plan, uploads a bounded batch, republishes the tables. */
  encode(command: GPUCommandContext): void {
    if (!this.valid) throw new Error("GI SDF world is unavailable");
    this.observe(command);
    const plan = this.#plan;
    if (plan !== null) {
      this.#plan = null;
      if (plan.baseRevision !== this.#revision) this.#evidence.stalePlans++;
      else this.#apply(plan);
    }
    this.#upload();
    if (this.#tablesDirty && this.#current !== null) this.#publish(command, this.#current);
  }

  #apply(plan: PreparedPlan): void {
    for (const key of plan.evict) {
      if (this.#resident.delete(key)) this.#evidence.evictedMips++;
    }
    const evicted = new Set(plan.evict);
    this.#uploadQueue = this.#uploadQueue.filter((item) => !evicted.has(item.key));
    for (const item of plan.admit) {
      this.#resident.set(item.key, {
        asset: item.asset,
        mip: item.mip,
        slots: item.slots,
        pendingBricks: item.slots.length
      });
      item.slots.forEach((slot, index) =>
        this.#uploadQueue.push({ key: item.key, slot, bytes: item.bricks[index]! })
      );
    }
    this.#current = plan;
    this.#revision++;
    this.#tablesDirty = true;
  }

  #upload(): void {
    if (this.#uploadQueue.length === 0) return;
    const batch = this.#uploadQueue.splice(0, this.settings.uploadBricksPerFrame);
    for (const run of packGiSdfUploadRuns(
      this.settings.atlas,
      batch.map(({ slot, bytes }) => ({ slot, bytes }))
    )) {
      const origin = giSdfSlotTexel(this.settings.atlas, run.slot);
      writeGpuTexture(
        this.device.queue,
        "GI/sdf/atlas",
        { texture: this.atlas, origin: { x: origin[0], y: origin[1], z: origin[2] } },
        run.texels,
        {
          offset: 0,
          bytesPerRow: MESH_SDF_BRICK_BRIXELS_V1 * run.bricks,
          rowsPerImage: MESH_SDF_BRICK_BRIXELS_V1
        },
        {
          width: MESH_SDF_BRICK_BRIXELS_V1 * run.bricks,
          height: MESH_SDF_BRICK_BRIXELS_V1,
          depthOrArrayLayers: MESH_SDF_BRICK_BRIXELS_V1
        }
      );
      this.#evidence.uploadedBytes += run.texels.byteLength;
    }
    for (const item of batch) {
      const mip = this.#resident.get(item.key);
      if (mip !== undefined && --mip.pendingBricks === 0) this.#tablesDirty = true;
    }
    this.#evidence.uploadedBricks += batch.length;
  }

  #publish(command: GPUCommandContext, plan: PreparedPlan): void {
    const assetIndex = new Map(plan.assets.map((asset, index) => [asset.key, index]));
    const published: GiSdfPublishedMip[] = [];
    for (const mip of this.#resident.values()) {
      const asset = assetIndex.get(mip.asset);
      if (asset !== undefined && mip.pendingBricks === 0)
        published.push({ asset, mip: mip.mip, slots: mip.slots });
    }
    published.sort((a, b) => a.asset - b.asset || a.mip - b.mip);
    const tables = encodeGiSdfTables(plan.assets, published, this.settings.maxLookupEntries);
    const instances = encodeGiSdfInstances(plan.instances);
    // The grid depends on the plan only (not on residency): built once per plan.
    let grid = this.#grids.get(plan);
    if (grid === undefined) {
      grid = buildGiSdfInstanceGrid(plan.assets, plan.instances, plan.geometry, this.settings.maxGridEntries);
      this.#grids.set(plan, grid);
    }
    this.#write(command, "assets", tables.assets);
    this.#write(command, "lookup", tables.lookup);
    this.#write(command, "instances", instances);
    this.#write(command, "grid-offsets", grid.offsets);
    this.#write(command, "grid-instances", grid.instances);
    this.#assetCount = plan.assets.length;
    this.#instanceCount = plan.instances.length;
    this.#evidence.publishedMips = published.length - tables.lookupOverflow.length;
    this.#evidence.lookupOverflowMips = tables.lookupOverflow.length;
    this.#evidence.lookupEntries = tables.lookupEntries;
    this.#evidence.gridEntries = grid.entries;
    this.#tablesDirty = false;
    this.#tablesRevision++;
    this.#published = true;
    const masks = new Uint8Array(plan.assets.length);
    const view = new DataView(tables.assets.buffer);
    for (let asset = 0; asset < plan.assets.length; asset++)
      masks[asset] = view.getUint32(asset * GI_SDF_ASSET_RECORD_BYTES + 52, true) & 7;
    this.#publication = Object.freeze({
      revision: this.#tablesRevision,
      assets: plan.assets,
      instances: plan.instances,
      geometry: plan.geometry,
      grid,
      assetMipMasks: masks
    });
  }

  readonly #grids = new WeakMap<PreparedPlan, GiSdfInstanceGrid>();
  #publication: GiSdfPublication | null = null;

  /** Host copy of the tables last written (the composition reads them in the same command). */
  get publication(): GiSdfPublication | null {
    return this.#publication;
  }

  /** Geometry of the plan waiting for encode(), or of the current one. */
  get plannedGeometry(): GiSdfWorldGeometry | null {
    return (this.#plan ?? this.#current)?.geometry ?? null;
  }

  #write(command: GPUCommandContext, label: string, data: ArrayBufferView<ArrayBuffer>): void {
    const bytes = Math.max(16, Math.ceil(data.byteLength / 16) * 16);
    let table = this.#tables.get(label);
    if (table === undefined || table.buffer.size < bytes) {
      // Grow geometrically; the old buffer retires after the fence of this frame's command.
      const capacity = Math.max(bytes, table === undefined ? 0 : table.buffer.size * 2);
      const buffer = this.allocate(label, capacity, BUFFER_USAGE);
      if (table !== undefined) this.deferRelease([table.buffer]);
      table = { buffer, label };
      this.#tables.set(label, table);
    }
    const padded = new Uint8Array(bytes);
    padded.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    command.writeBuffer(table.buffer, 0, padded.buffer, 0, bytes);
  }

  /** The published tables, or null before the first publication. */
  bindings(): GiSdfWorldBindings | null {
    if (!this.#published || !this.valid) return null;
    return Object.freeze({
      atlas: this.#atlasView,
      assets: this.#tables.get("assets")!.buffer,
      lookup: this.#tables.get("lookup")!.buffer,
      instances: this.#tables.get("instances")!.buffer,
      gridOffsets: this.#tables.get("grid-offsets")!.buffer,
      gridInstances: this.#tables.get("grid-instances")!.buffer,
      assetCount: this.#assetCount,
      instanceCount: this.#instanceCount,
      revision: this.#tablesRevision
    });
  }

  /** Slots of a resident asset mip (oracles and diagnostics). */
  residentSlots(assetKey: string, mip: number): Uint32Array | undefined {
    return this.#resident.get(giSdfAssetMipKey(assetKey, mip))?.slots;
  }

  /** Slots of an asset mip whose bricks are all uploaded, so the tables publish it. */
  publishedSlots(assetKey: string, mip: number): Uint32Array | undefined {
    const resident = this.#resident.get(giSdfAssetMipKey(assetKey, mip));
    return resident !== undefined && resident.pendingBricks === 0 ? resident.slots : undefined;
  }

  evidence(): GiSdfWorldEvidence {
    const plan = this.#current;
    let residentBricks = 0;
    for (const mip of this.#resident.values()) residentBricks += mip.slots.length;
    const size = this.settings.atlas.bricks.reduce(
      (product, count) => product * count * MESH_SDF_BRICK_BRIXELS_V1,
      1
    );
    return Object.freeze({
      products:
        plan === null
          ? 0
          : new Set(plan.assets.map((asset) => asset.key.slice(0, asset.key.lastIndexOf("/")))).size,
      productsWithoutSdf: plan?.productsWithoutSdf ?? 0,
      assets: plan?.assets.length ?? 0,
      instances: plan?.instances.length ?? 0,
      unmappedInstances: plan?.unmapped ?? 0,
      demandedMips: plan?.demands.length ?? 0,
      residentMips: this.#resident.size,
      missingMips: plan?.missing ?? 0,
      residentBricks,
      pendingUploadBricks: this.#uploadQueue.length,
      atlasBytes: size,
      bufferBytes: this.byteLength,
      ...this.#evidence
    });
  }
}

/** Record sizes, re-exported for binding layouts (P2-3). */
export const GI_SDF_RECORD_BYTES = Object.freeze({
  asset: GI_SDF_ASSET_RECORD_BYTES,
  instance: GI_SDF_INSTANCE_RECORD_BYTES
});

/** Minimal view of a resident Product (VirtualGeometryResidency) the SDF world needs. */
export interface GiSdfResidentProduct {
  readonly descriptor: {
    readonly productId: Uint8Array;
    readonly revision: number;
    readonly assetRecords: Uint8Array;
  };
  readonly productTableSlot: number;
  readonly productGeneration: number;
  readonly assetReferenceBegin: number;
  openMeshSdf(signal?: AbortSignal): Promise<GeometryMeshSdfSourceV1 | null>;
}

/** The SDF world input of one resident Product; a new revision or table generation is a new key. */
export function giSdfWorldProduct(product: GiSdfResidentProduct): GiSdfWorldProduct {
  const id = Array.from(product.descriptor.productId, (value) => value.toString(16).padStart(2, "0")).join(
    ""
  );
  return Object.freeze({
    key: `${id}:${product.descriptor.revision}:${product.productTableSlot}:${product.productGeneration}`,
    productTableSlot: product.productTableSlot,
    assetReferenceBegin: product.assetReferenceBegin,
    assetCount: product.descriptor.assetRecords.byteLength / 128,
    openMeshSdf: (signal?: AbortSignal) => product.openMeshSdf(signal)
  });
}
