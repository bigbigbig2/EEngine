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
  | "spatialCoverageCounts"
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
  | "descriptorMutations"
  | "vsmCullAux";
let nextContentNamespace = 1;

/**
 * R2.07 Directional VSM per-serial debt telemetry ABI inside `overflowCounters` (256 B = 64 u32).
 * Words [0..16] (68 B = VSM_DEBT_RESET_BYTES) strictly reset on every frameSerial.
 * Words [17..20] hold generation-monotonic peaks, reset on fullInvalidate / clearForDeviceEpoch.
 */
export const VSM_DEBT_TELEMETRY_WORDS = Object.freeze({
  missOverflow: 0,
  evictions: 1,
  touches: 2,
  coarseFailures: 3,
  pending: 7,
  frameSerial: 8,
  demand: 9,
  issued: 10,
  aged: 11,
  maxAge: 12,
  continuation: 13,
  sampledMissing: 14,
  sampledUnresolved: 15,
  generation: 16,
  peakDemand: 17,
  peakPending: 18,
  peakAge: 19,
  peakSampledMissing: 20
} as const);

export const VSM_DEBT_RESET_BYTES = 17 * 4;

/** GPU-resident diagnostic locations. Consumers must not map them to steer work. */
export interface VsmDiagnostics {
  readonly generation: GPUBuffer;
  readonly pageDemand: Readonly<{ buffer: GPUBuffer; byteOffset: number }>;
  readonly allocationFailure: Readonly<{ buffer: GPUBuffer; byteOffset: number }>;
  readonly debt: Readonly<{
    buffer: GPUBuffer;
    frameSerialByteOffset: number;
    demandByteOffset: number;
    issuedByteOffset: number;
    pendingByteOffset: number;
    agedByteOffset: number;
    maxAgeByteOffset: number;
    continuationByteOffset: number;
    sampledMissingByteOffset: number;
    sampledUnresolvedByteOffset: number;
    generationByteOffset: number;
    peakDemandByteOffset: number;
    peakPendingByteOffset: number;
    peakAgeByteOffset: number;
    peakSampledMissingByteOffset: number;
  }>;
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
  private _localShadowActive = false;
  private _partitionEpoch = 0;
  private readonly buffers = new Map<VsmBufferKey, GPUBuffer>();
  private destroyed = false;
  private retired = false;
  private pendingRetirement: Promise<void> | null = null;
  private readonly demandReuse = new WeakMap<object, boolean>();
  private readonly spatialUpdates = new WeakSet<object>();
  private readonly spatialDeltas = new WeakSet<object>();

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

  /**
   * Static Sun VSM slot count when separated single-pool dynamic composite pairing is active.
   * Pure static scenes use the full `activeSunSlots` without reserving composite slots.
   */
  sunStaticSlots(separatedMode: boolean): number {
    const total = this.activeSunSlots;
    if (!separatedMode) {
      return total;
    }
    const reserved = Math.min(this.capabilities.dynamicCompositeReservedSlots, Math.floor(total / 4));
    return Math.max(this.capabilities.coarseReservedSlots + 1, total - reserved);
  }

  noteSpatialUpdate(command: object): void { this.spatialUpdates.add(command); }
  spatialUpdated(command: object): boolean { return this.spatialUpdates.has(command); }
  noteSpatialDelta(command: object): void { this.spatialDeltas.add(command); }
  spatialDelta(command: object): boolean { return this.spatialDeltas.has(command); }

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
        width: capabilities.atlasWidth,
        height: capabilities.atlasHeight,
        depthOrArrayLayers: 1
      },
      dimension: "2d",
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    this.accounting?.trackTexture(
      this.atlasDepth,
      capabilities.atlasWidth * capabilities.atlasHeight * 4,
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
    // Card H2 (VSM 2.0): 3 disjoint planes in one storage binding (no pcss_blur vs depth conflict):
    //   Plane 0 [0, N):   receiver PCSS blur radius (bitcast<u32>(blur))
    //   Plane 1 [N, 2N):  receiver deepest light.z (vsm_ordered_depth(light.z) -> receiver_min_rz)
    //   Plane 2 [2N, 3N): raw 8x4 sub-page receiver occupancy bitmask
    this.createBuffer("receiverMinimumDepth", capabilities.virtualEntryCount * 12,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
    this.createBuffer(
      "vsmCullAux",
      capabilities.cullAuxLayout.totalBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    // Conservative uninitialized spatial coverage: header [0..3] = 0, bitmap words = 0xffffffff
    // so standalone receiver demand (e.g. G:vsm-n3) never treats unbuilt coverage as "zero casters";
    // VsmDepthBoundsPass clears and publishes exact coverage on its first fullSpatialRebuild.
    const spatialWords = 4 + Math.ceil(capabilities.requestedPagesBytes / 4) * 2;
    const spatialInit = new Uint32Array(spatialWords);
    spatialInit.fill(0xffffffff, 4);
    this.createBuffer("spatialCoverage", 16 + capabilities.requestedPagesBytes * 2,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, spatialInit);
    this.createBuffer("spatialCoverageCounts", capabilities.virtualEntryCount * 8,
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

  get vsmCullAux(): GPUBuffer | null {
    return this.getBuffer("vsmCullAux");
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
      // Allocation words: [0..3] fine/coarse misses, evictions, touches, coarse failures.
      // Word 7: pending unwritten dirty pages. Words [8..16]: per-serial debt telemetry; [17..20]: peaks.
      allocationFailure: Object.freeze({ buffer: allocationFailure, byteOffset: 0 }),
      debt: Object.freeze({
        buffer: allocationFailure,
        frameSerialByteOffset: VSM_DEBT_TELEMETRY_WORDS.frameSerial * 4,
        demandByteOffset: VSM_DEBT_TELEMETRY_WORDS.demand * 4,
        issuedByteOffset: VSM_DEBT_TELEMETRY_WORDS.issued * 4,
        pendingByteOffset: VSM_DEBT_TELEMETRY_WORDS.pending * 4,
        agedByteOffset: VSM_DEBT_TELEMETRY_WORDS.aged * 4,
        maxAgeByteOffset: VSM_DEBT_TELEMETRY_WORDS.maxAge * 4,
        continuationByteOffset: VSM_DEBT_TELEMETRY_WORDS.continuation * 4,
        sampledMissingByteOffset: VSM_DEBT_TELEMETRY_WORDS.sampledMissing * 4,
        sampledUnresolvedByteOffset: VSM_DEBT_TELEMETRY_WORDS.sampledUnresolved * 4,
        generationByteOffset: VSM_DEBT_TELEMETRY_WORDS.generation * 4,
        peakDemandByteOffset: VSM_DEBT_TELEMETRY_WORDS.peakDemand * 4,
        peakPendingByteOffset: VSM_DEBT_TELEMETRY_WORDS.peakPending * 4,
        peakAgeByteOffset: VSM_DEBT_TELEMETRY_WORDS.peakAge * 4,
        peakSampledMissingByteOffset: VSM_DEBT_TELEMETRY_WORDS.peakSampledMissing * 4
      }),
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
      staticAtlasBytes: 0,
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
    initial?: ArrayLike<number>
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

  get isRetired(): boolean {
    return this.retired;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  /** Fence-safe retirement: retains GPU backing buffers and atlas until `fence` settles. */
  retireAfterFence(fence: Promise<void>): Promise<void> {
    this.retired = true;
    if (this.destroyed) {
      return Promise.resolve();
    }
    if (this.pendingRetirement !== null) {
      return this.pendingRetirement;
    }
    this.pendingRetirement = Promise.resolve(fence)
      .catch(() => undefined)
      .then(() => {
        this.destroy();
      });
    return this.pendingRetirement;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.retired = true;
    this.accounting?.destroyedPhysical(this.atlasDepth);
    this.atlasDepth?.destroy();
    for (const buffer of this.buffers.values()) {
      this.accounting?.destroyedPhysical(buffer);
      buffer.destroy();
    }
    this.buffers.clear();
  }
}
