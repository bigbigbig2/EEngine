import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { VsmCapabilities } from "./VsmCapabilities.js";
import { VSM_RASTER_STATUS_BYTES, VSM_RASTER_STATUS_LIVE_BYTES } from "../../gpu/GpuVsmGeometryAbi.js";
import { VSM_ADMISSION_ABI, VSM_RESIDENCY_INDIRECT } from "../../gpu/GpuVsmAdmissionAbi.js";

export type VsmBufferKey =
  | "pageTable"
  | "metaTable"
  | "demand"
  | "allocation"
  | "rasterStatus"
  | "generation"
  | "overflowCounters"
  | "pageConstants"
  | "requestedPages"
  | "receiverSeeds"
  | "receiverMinimumDepth"
  | "spatialCoverage"
  | "receiverPriority"
  | "receiverPeakPriority"
  | "admittedPages"
  | "admissionStatistics"
  | "missingPages"
  | "demandWords"
  | "demandScan"
  | "demandIndirect"
  | "slotCandidates"
  | "contentVersion"
  | "depthRange"
  | "samplingDescriptors"
  | "descriptorMutations";
let nextContentNamespace = 1;

/** GPU-resident diagnostic locations. Consumers must not map them to steer work. */
export interface VsmDiagnostics {
  readonly generation: GPUBuffer;
  readonly pageDemand: Readonly<{ buffer: GPUBuffer; byteOffset: number }>;
  readonly allocationFailure: Readonly<{ buffer: GPUBuffer; byteOffset: number }>;
  readonly dirtyPages: Readonly<{
    buffer: GPUBuffer;
    byteOffset: number;
    byteLength: number;
    countByteOffset: number;
    stride: number;
  }>;
  readonly rasterWork: Readonly<{
    buffer: GPUBuffer;
    byteOffset: number;
    headerBytes: number;
    stride: number;
    verticesByteOffset: number;
    trianglesByteOffset: number;
    incidencesByteOffset: number;
    incidenceHighByteOffset: number;
    completedChunksByteOffset: number;
    staticDirtyPagesByteOffset: number;
    dynamicOnlyPagesByteOffset: number;
    staticTrianglesByteOffset: number;
    dynamicTrianglesByteOffset: number;
  }>;
  readonly atlasPixels: number;
  readonly staticAtlasBytes: number;
  readonly samplingFallback: null;
  readonly overflowMask: null;
  readonly admission: Readonly<{
    buffer: GPUBuffer;
    rawFineCountByteOffset: number;
    admittedFineCountByteOffset: number;
    fineCapacity: number;
  }>;
}

/** Persistent device-local VSM storage. FrameGraph owns only per-frame scratch. */
export class VsmResources {
  readonly namespace: number;
  readonly profile: VsmCapabilities["profile"];
  readonly atlasDepth: GPUTexture | null;
  readonly atlasDepthView: GPUTextureView | null;
  private _staticAtlasDepth: GPUTexture | null = null;
  private _staticAtlasDepthView: GPUTextureView | null = null;
  private _localShadowActive = false;
  private _partitionEpoch = 0;
  private readonly buffers = new Map<VsmBufferKey, GPUBuffer>();
  private destroyed = false;
  private readonly demandReuse = new WeakMap<object, boolean>();
  private readonly spatialUpdates = new WeakSet<object>();

  /** Toggle shared-atlas physical slot partitioning between Sun VSM and Local VSM.
   * Returns true when the partition transitioned and callers should bump projectionEpoch. */
  setLocalShadowActive(active: boolean): boolean {
    const next = active && this.capabilities.localReservedSlots > 0;
    if (this._localShadowActive === next) {
      return false;
    }
    this._localShadowActive = next;
    this._partitionEpoch = (this._partitionEpoch + 1) >>> 0;
    return true;
  }

  get localShadowActive(): boolean {
    return this._localShadowActive;
  }

  get partitionEpoch(): number {
    return this._partitionEpoch;
  }

  /** Effective physical slot count available to Directional Sun VSM on the current frame. */
  get activeSunSlots(): number {
    if (this._localShadowActive && this.capabilities.localReservedSlots > 0) {
      return this.capabilities.sunSlotsWhenLocalActive;
    }
    return this.capabilities.residentSlots;
  }

  /** Disjoint physical slot slice [base, base + count) exclusively owned by Local Light VSM. */
  get localSlotRange(): Readonly<{ base: number; count: number }> {
    const count = this.capabilities.localReservedSlots;
    const base = this.capabilities.sunSlotsWhenLocalActive;
    return { base, count };
  }

  noteSpatialUpdate(command: object): void { this.spatialUpdates.add(command); }
  spatialUpdated(command: object): boolean { return this.spatialUpdates.has(command); }

  recordDemandReuse(command: object, reused: boolean): void {
    this.demandReuse.set(command, reused);
  }

  reusesDemand(command: object): boolean {
    return this.demandReuse.get(command) === true;
  }


  private constructor(
    private readonly device: GPUDevice,
    readonly capabilities: VsmCapabilities,
    private readonly accounting?: ResourceAccounting
  ) {
    if (nextContentNamespace >= 0xfffffffe) {
      throw new RangeError("VSM content namespace exhausted");
    }
    this.namespace = nextContentNamespace++;
    this.profile = capabilities.profile;
    if (capabilities.profile === "shadow-disabled") {
      this.atlasDepth = null;
      this.atlasDepthView = null;
      return;
    }
    const contentNamespace = this.namespace;
    this.atlasDepth = device.createTexture({
      label: `VSM/${capabilities.profile}/depth-atlas`,
      size: {
        width: capabilities.atlasDimension,
        height: capabilities.atlasDimension,
        depthOrArrayLayers: 1
      },
      dimension: "2d",
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    this.accounting?.trackTexture(
      this.atlasDepth,
      capabilities.atlasDimension * capabilities.atlasDimension * 4,
      "VsmResources",
      "atlas"
    );
    this.atlasDepthView = this.atlasDepth.createView({ dimension: "2d", aspect: "all" });
    this.createBuffer(
      "pageTable",
      capabilities.pageTableBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.createBuffer(
      "samplingDescriptors",
      capabilities.virtualEntryCount * 16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    );
    this.createBuffer("receiverSeeds", capabilities.requestedPagesBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    this.createBuffer("receiverMinimumDepth", capabilities.virtualEntryCount * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    this.createBuffer("spatialCoverage", 16 + capabilities.requestedPagesBytes * 2,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
    this.createBuffer(
      "descriptorMutations",
      16 + capabilities.requestedPagesBytes + Math.ceil(capabilities.residentSlots / 32) * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    );
    this.createBuffer(
      "metaTable",
      capabilities.metaTableBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.createBuffer(
      "demand",
      capabilities.demandBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.createBuffer(
      "allocation",
      capabilities.allocationBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.createBuffer(
      "rasterStatus",
      VSM_RASTER_STATUS_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.createBuffer("generation", 256, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    this.createBuffer(
      "overflowCounters",
      256,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.createBuffer(
      "depthRange",
      48,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    );
    this.createBuffer(
      "pageConstants",
      VSM_PROJECTION_CONSTANT_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    for (const key of ["requestedPages", "admittedPages"] as const) {
      this.createBuffer(
        key,
        capabilities.requestedPagesBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
    }
    this.createBuffer(
      "missingPages",
      capabilities.demandCapacity * 16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.createBuffer(
      "receiverPriority",
      capabilities.receiverPriorityBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.createBuffer(
      "receiverPeakPriority",
      capabilities.receiverPriorityBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.createBuffer(
      "admissionStatistics",
      VSM_ADMISSION_ABI.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.createBuffer(
      "demandWords",
      capabilities.demandWordsBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.createBuffer(
      "demandScan",
      capabilities.demandScanBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.createBuffer(
      "demandIndirect",
      VSM_RESIDENCY_INDIRECT.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    this.createBuffer(
      "slotCandidates",
      capabilities.slotCandidatesBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.createBuffer("contentVersion", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, [
      0,
      0,
      0,
      contentNamespace
    ]);
  }

  static create(
    device: GPUDevice,
    capabilities: VsmCapabilities,
    accounting?: ResourceAccounting
  ): VsmResources {
    return new VsmResources(device, capabilities, accounting);
  }

  get staticAtlasDepth(): GPUTexture | null {
    return this._staticAtlasDepth;
  }

  get staticAtlasDepthView(): GPUTextureView | null {
    return this._staticAtlasDepthView;
  }

  /** Lazily allocate the static-layer backing depth atlas only when dynamic
   * WPO casters activate separate static/dynamic VSM caching (0 B on static scenes). */
  ensureStaticAtlas(): { readonly texture: GPUTexture; readonly view: GPUTextureView } {
    if (this.destroyed || this.profile === "shadow-disabled" || !this.atlasDepth) {
      throw new Error("VSM static depth atlas is unavailable for this profile");
    }
    if (!this._staticAtlasDepth || !this._staticAtlasDepthView) {
      this._staticAtlasDepth = this.device.createTexture({
        label: `VSM/${this.capabilities.profile}/static-depth-atlas`,
        size: {
          width: this.capabilities.atlasDimension,
          height: this.capabilities.atlasDimension,
          depthOrArrayLayers: 1
        },
        dimension: "2d",
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      this.accounting?.trackTexture(
        this._staticAtlasDepth,
        this.capabilities.atlasDimension * this.capabilities.atlasDimension * 4,
        "VsmResources",
        "atlas"
      );
      this._staticAtlasDepthView = this._staticAtlasDepth.createView({ dimension: "2d", aspect: "all" });
    }
    return { texture: this._staticAtlasDepth, view: this._staticAtlasDepthView };
  }

  get depthRange(): GPUBuffer | null {
    return this.getBuffer("depthRange");
  }

  get pageTable(): GPUBuffer | null {
    return this.getBuffer("pageTable");
  }
  get metaTable(): GPUBuffer | null {
    return this.getBuffer("metaTable");
  }
  get demand(): GPUBuffer | null {
    return this.getBuffer("demand");
  }
  get allocation(): GPUBuffer | null {
    return this.getBuffer("allocation");
  }
  get rasterStatus(): GPUBuffer | null {
    return this.getBuffer("rasterStatus");
  }
  get generation(): GPUBuffer | null {
    return this.getBuffer("generation");
  }
  get overflowCounters(): GPUBuffer | null {
    return this.getBuffer("overflowCounters");
  }

  get pageConstants(): GPUBuffer | null {
    return this.getBuffer("pageConstants");
  }
  get requestedPages(): GPUBuffer | null {
    return this.getBuffer("requestedPages");
  }
  get missingPages(): GPUBuffer | null {
    return this.getBuffer("missingPages");
  }
  get demandScan(): GPUBuffer | null {
    return this.getBuffer("demandScan");
  }
  get demandIndirect(): GPUBuffer | null {
    return this.getBuffer("demandIndirect");
  }
  get slotCandidates(): GPUBuffer | null {
    return this.getBuffer("slotCandidates");
  }
  /** version, frame dirty marker, last generation, immutable owner namespace. */
  get contentVersion(): GPUBuffer | null {
    return this.getBuffer("contentVersion");
  }

  private descriptorEpoch = 0;

  get samplingDescriptorEpoch(): number {
    return this.descriptorEpoch;
  }

  noteDescriptorReset(): void {
    this.descriptorEpoch++;
  }

  diagnostics(): VsmDiagnostics | null {
    if (this.profile === "shadow-disabled") return null;
    const generation = this.generation;
    const pageDemand = this.demand;
    const allocationFailure = this.overflowCounters;
    const dirtyPages = this.allocation;
    const rasterWork = this.rasterStatus;
    if (!generation || !pageDemand || !allocationFailure || !dirtyPages || !rasterWork || !this.atlasDepth)
      return null;
    return Object.freeze({
      generation,
      pageDemand: Object.freeze({ buffer: pageDemand, byteOffset: 0 }),
      // Allocation words: fine/coarse misses, evictions, touches, coarse failures.
      // Caster/raster occupy words 4..5. Query counters are not produced.
      allocationFailure: Object.freeze({ buffer: allocationFailure, byteOffset: 0 }),
      dirtyPages: Object.freeze({
        buffer: dirtyPages,
        byteOffset: 16,
        byteLength: dirtyPages.size - 16,
        countByteOffset: 4,
        stride: 32
      }),
      rasterWork: Object.freeze({
        buffer: rasterWork,
        byteOffset: 0,
        headerBytes: VSM_RASTER_STATUS_LIVE_BYTES,
        stride: 4,
        verticesByteOffset: 28,
        trianglesByteOffset: 32,
        incidencesByteOffset: 36,
        incidenceHighByteOffset: 44,
        completedChunksByteOffset: 8,
        staticDirtyPagesByteOffset: 56,
        dynamicOnlyPagesByteOffset: 60,
        staticTrianglesByteOffset: 64,
        dynamicTrianglesByteOffset: 68
      }),
      atlasPixels: this.atlasDepth.width * this.atlasDepth.height,
      staticAtlasBytes: this._staticAtlasDepth
        ? this._staticAtlasDepth.width * this._staticAtlasDepth.height * 4
        : 0,
      samplingFallback: null,
      overflowMask: null,
      admission: Object.freeze({
        buffer: this.getBuffer("admissionStatistics")!,
        rawFineCountByteOffset: VSM_ADMISSION_ABI.rawFineCountWord * 4,
        admittedFineCountByteOffset: VSM_ADMISSION_ABI.admittedFineCountWord * 4,
        fineCapacity: this.capabilities.residentSlots - this.capabilities.coarseReservedSlots
      })
    });
  }

  getBuffer(key: VsmBufferKey): GPUBuffer | null {
    return this.buffers.get(key) ?? null;
  }

  private createBuffer(
    key: VsmBufferKey,
    requestedSize: number,
    usage: GPUBufferUsageFlags,
    initial?: readonly number[]
  ): void {
    const size = Math.max(4, Math.ceil(requestedSize / 4) * 4);
    if (
      !Number.isSafeInteger(size) ||
      size > this.capabilities.limits.maxStorageBufferBindingSize ||
      size > this.capabilities.limits.maxBufferSize
    ) {
      throw new Error(`VSM ${key} buffer exceeds negotiated device limits`);
    }
    this.buffers.set(
      key,
      this.device.createBuffer({
        label: `VSM/${this.capabilities.profile}/${key}`,
        size,
        usage,
        mappedAtCreation: true
      })
    );
    const buffer = this.buffers.get(key)!;
    this.accounting?.trackBuffer(buffer, "VsmResources", "resident");
    const mapped = buffer.getMappedRange();
    new Uint8Array(mapped).fill(0);
    if (initial !== undefined) {
      new Uint32Array(mapped).set(initial);
    }
    buffer.unmap();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.accounting?.destroyedPhysical(this.atlasDepth);
    this.atlasDepth?.destroy();
    this.accounting?.destroyedPhysical(this._staticAtlasDepth);
    this._staticAtlasDepth?.destroy();
    this._staticAtlasDepth = null;
    this._staticAtlasDepthView = null;
    for (const buffer of this.buffers.values()) {
      this.accounting?.destroyedPhysical(buffer);
      buffer.destroy();
    }
    this.buffers.clear();
  }
}
