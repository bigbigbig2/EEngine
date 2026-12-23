import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { submitGpuCommands, writeGpuBuffer } from "../../gpu/GpuQueueEvidence.js";
import { IMPOSTOR_META_STRIDE } from "../../shaders/foliage/octahedral_impostor.js";
import {
  CANOPY_VOLUME_BYTES_PER_LAYER,
  CANOPY_VOLUME_GRID_DIM,
  CANOPY_VOLUME_HEADER_WORDS,
  CANOPY_VOLUME_WORDS_PER_LAYER
} from "../../shaders/foliage/foliage_optics.js";

/**
 * Immutable prototype-level Octahedral Impostor descriptor returned by
 * `bakeOctahedralImpostor` and attachable to `Geometry.impostor` / `Mesh.impostor`.
 * Holds no GPU resource ownership; the device-level `OctahedralImpostorAtlas`
 * owns all array textures, metadata buffers, and 3D volumetric canopy AO tables.
 */
export interface OctahedralImpostorHandle {
  readonly layerIndex: number;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly mipCount: number;
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly alphaCutoff: number;
  readonly subsurfaceColor: readonly [number, number, number];
  readonly subsurfaceWeight: number;
  readonly subsurfacePower: number;
  readonly subsurfaceThickness: number;
  readonly depthScale: number;
}

export interface OctahedralImpostorAtlasConfig {
  /** Atlas width/height per layer (must be gridSize * cellSize). Default 1024 (8x8 x 128). */
  readonly atlasSize?: number;
  /** Number of octahedral cells per axis (N x N). Default 8. */
  readonly gridSize?: number;
  /** Maximum prototype layers in the 2D texture array. Default 16 (grows dynamically if needed). */
  readonly maxLayers?: number;
}

export interface OctahedralImpostorAtlasBindings {
  readonly albedoAlphaView: GPUTextureView;
  readonly normalDepthView: GPUTextureView;
  readonly ormSssView: GPUTextureView;
  readonly canopyVisView: GPUTextureView;
  readonly sampler: GPUSampler;
  readonly metaBuffer: GPUBuffer;
  readonly geometryToLayerBuffer: GPUBuffer;
  readonly canopyVolumeBuffer: GPUBuffer;
  readonly layerCount: number;
  readonly atlasSize: number;
  readonly mipCount: number;
}

function mipLevelCount(size: number, cellSize: number): number {
  // Never downsample below 2x2 texels per octahedral cell so cell boundaries stay exact.
  let mips = 1;
  let cell = cellSize;
  let total = size;
  while (cell >= 4 && total >= 4 && (cell & 1) === 0 && (total & 1) === 0) {
    cell >>= 1;
    total >>= 1;
    mips++;
  }
  return mips;
}

export type OctahedralImpostorAtlasFormat = "rgba8unorm" | "bc7-rgba-unorm";

function textureArrayBytes(
  size: number,
  layers: number,
  mips: number,
  format: OctahedralImpostorAtlasFormat
): number {
  let perLayer = 0;
  let dim = size;
  for (let m = 0; m < mips; m++) {
    if (format === "bc7-rgba-unorm") {
      const blocks = Math.ceil(dim / 4);
      perLayer += blocks * blocks * 16;
    } else {
      perLayer += dim * dim * 4;
    }
    dim = Math.max(1, dim >> 1);
  }
  return perLayer * layers;
}

/**
 * Per-GraphicsContext owner of the 4-texture 2D-array Octahedral Impostor Atlas
 * (albedoAlpha, normalDepth, ormSss, canopyVis), prototype metadata table, and
 * packed 16^3 per-species 3D Volumetric Canopy AO storage buffer for NativeSurface.
 *
 * Strictly lazy: allocates 0 GPU bytes until the first tree prototype is baked
 * or registered, guaranteeing 0 VRAM / 0 CPU tax on non-impostor scenes (V5).
 */
export class OctahedralImpostorAtlas {
  private atlasSize = 1024;
  private gridSize = 8;
  private cellSize = 128;
  private mipCount = 7;
  private format: OctahedralImpostorAtlasFormat = "rgba8unorm";
  private layerCapacity = 0;
  private readonly layers: OctahedralImpostorHandle[] = [];
  private albedoAlphaTex: GPUTexture | undefined;
  private normalDepthTex: GPUTexture | undefined;
  private ormSssTex: GPUTexture | undefined;
  private canopyVisTex: GPUTexture | undefined;
  private albedoAlphaView: GPUTextureView | undefined;
  private normalDepthView: GPUTextureView | undefined;
  private ormSssView: GPUTextureView | undefined;
  private canopyVisView: GPUTextureView | undefined;
  private sampler: GPUSampler | undefined;
  private metaBuffer: GPUBuffer | undefined;
  private geometryToLayerBuffer: GPUBuffer | undefined;
  private geometryToLayerCapacity = 0;
  private geometryToLayerCpu = new Int32Array(0);
  private canopyVoxelStore: GPUBuffer | undefined;
  private canopyVolumeBuf: GPUBuffer | undefined;
  private canopyVolumeBytes = 0;
  private canopyVolumeDirty = false;
  private readonly resourceHandles = new Map<GPUTexture | GPUBuffer, ResourceHandle>();
  private readonly retiringResources = new Set<GPUTexture | GPUBuffer>();
  private lastSubmittedFence: Promise<void> | undefined;
  private pendingReservedLayers = 0;
  private pendingGridSize: number | undefined;
  private pendingCellSize: number | undefined;
  private pendingFormat: OctahedralImpostorAtlasFormat | undefined;
  private geometryMapDirty = false;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting: ResourceAccounting
  ) {}

  get layerCount(): number {
    return this.layers.length;
  }

  get hasLayers(): boolean {
    return this.layers.length + this.pendingReservedLayers > 0;
  }

  /** Current allocated 2D-array layer capacity (0 before first allocation). */
  get capacity(): number {
    return this.layerCapacity;
  }

  /** Number of replaced GPU resources still waiting on an in-flight completion fence. */
  get retiringResourceCount(): number {
    return this.retiringResources.size;
  }

  /** Tracks the latest submission fence known to reference this atlas's GPU resources. */
  noteSubmittedFence(fence: Promise<void>): void {
    const settled = fence.then(
      () => undefined,
      () => undefined
    );
    this.lastSubmittedFence =
      this.lastSubmittedFence !== undefined
        ? Promise.allSettled([this.lastSubmittedFence, settled]).then(() => undefined)
        : settled;
  }

  /**
   * Frame-start hook invoked from `GraphicsContext.encodeFrameMaintenance(command)`.
   * Records the frame's completion fence for retirement safety and rebuilds any dirty
   * geometry-to-layer / canopy volume table directly inside `command` (zero private submit).
   */
  prepareFrame(command: GPUCommandContext): void {
    if (this.destroyed || this.layers.length === 0) {
      return;
    }
    command.observeSubmission({
      submitted: (fence) => this.noteSubmittedFence(fence),
      aborted: () => {},
      failed: () => {}
    });
    if (this.geometryToLayerBuffer === undefined) {
      this.syncGeometryLayerMapping(16, new Map(), command);
    }
    if (this.canopyVoxelStore !== undefined && (this.canopyVolumeBuf === undefined || this.canopyVolumeDirty)) {
      this.rebuildCanopyVolumeBuffer(command);
    }
  }

  get currentAtlasSize(): number {
    return this.atlasSize;
  }

  get currentGridSize(): number {
    return this.gridSize;
  }

  get currentCellSize(): number {
    return this.cellSize;
  }

  get currentMipCount(): number {
    return this.mipCount;
  }

  get textureFormat(): OctahedralImpostorAtlasFormat {
    return this.format;
  }

  /** Packed Group 1 @binding(25) 3D Volumetric Canopy AO buffer for NativeSurface, or null when empty. */
  get canopyVolumeBuffer(): GPUBuffer | null {
    if (this.destroyed || this.layers.length === 0 || this.canopyVoxelStore === undefined) {
      return null;
    }
    if (this.canopyVolumeBuf === undefined || this.canopyVolumeDirty) {
      this.rebuildCanopyVolumeBuffer();
    }
    return this.canopyVolumeBuf ?? null;
  }

  get allocatedBytes(): number {
    if (!this.albedoAlphaTex) {
      return 0;
    }
    const texBytes = textureArrayBytes(this.atlasSize, this.layerCapacity, this.mipCount, this.format) * 4;
    const metaBytes = Math.max(1, this.layerCapacity) * IMPOSTOR_META_STRIDE;
    const mapBytes = Math.max(16, this.geometryToLayerCapacity * 4);
    const voxelStoreBytes = this.layerCapacity * CANOPY_VOLUME_BYTES_PER_LAYER;
    return texBytes + metaBytes + mapBytes + voxelStoreBytes + this.canopyVolumeBytes;
  }

  /**
   * Ensures the atlas texture arrays and canopy voxel store have capacity for `requiredLayers`
   * with the requested `(gridSize, cellSize)` layout. When `command` is provided, any array
   * growth copies encode directly into `command` (zero private `queue.submit`), old resources
   * retire strictly behind `command`'s completion fence (plus any earlier tracked frame fence),
   * and an aborted command rolls back to the previous live generation without destroying it.
   */
  ensureLayerCapacity(
    requiredLayers: number,
    gridSize = this.gridSize,
    cellSize = this.cellSize,
    preferredFormat?: OctahedralImpostorAtlasFormat,
    command?: GPUCommandContext
  ): {
    readonly albedoAlpha: GPUTexture;
    readonly normalDepth: GPUTexture;
    readonly ormSss: GPUTexture;
    readonly canopyVis: GPUTexture;
    readonly canopyVoxelStore: GPUBuffer;
    readonly atlasSize: number;
    readonly mipCount: number;
    readonly format: OctahedralImpostorAtlasFormat;
  } {
    if (this.destroyed) {
      throw new Error("OctahedralImpostorAtlas is destroyed");
    }
    if (!Number.isInteger(gridSize) || gridSize < 2 || gridSize > 32) {
      throw new RangeError(`Impostor gridSize must be an integer in [2, 32]; got ${gridSize}`);
    }
    if (!Number.isInteger(cellSize) || cellSize < 16 || (cellSize & (cellSize - 1)) !== 0) {
      throw new RangeError(`Impostor cellSize must be a power of two >= 16; got ${cellSize}`);
    }
    const requestedSize = gridSize * cellSize;
    if (requestedSize > this.device.limits.maxTextureDimension2D) {
      throw new RangeError(
        `Impostor atlas size ${requestedSize} exceeds device maxTextureDimension2D (${this.device.limits.maxTextureDimension2D})`
      );
    }
    if (requiredLayers > this.device.limits.maxTextureArrayLayers) {
      throw new RangeError(
        `Impostor layer count ${requiredLayers} exceeds device maxTextureArrayLayers (${this.device.limits.maxTextureArrayLayers})`
      );
    }

    if (this.albedoAlphaTex === undefined) {
      this.gridSize = gridSize;
      this.cellSize = cellSize;
      this.atlasSize = requestedSize;
      this.mipCount = mipLevelCount(this.atlasSize, this.cellSize);
      this.format = preferredFormat ?? "rgba8unorm";
      this.allocateArrays(Math.max(4, requiredLayers), command);
    } else if (requestedSize !== this.atlasSize || gridSize !== this.gridSize) {
      throw new RangeError(
        `OctahedralImpostorAtlas already initialized at ${this.gridSize}x${this.gridSize} (${this.atlasSize}px); cannot mix ${gridSize}x${gridSize} (${requestedSize}px) in the same array`
      );
    } else if (requiredLayers > this.layerCapacity) {
      const nextCap = Math.min(
        this.device.limits.maxTextureArrayLayers,
        Math.max(requiredLayers, this.layerCapacity * 2)
      );
      this.growArrays(nextCap, command);
    }

    return {
      albedoAlpha: this.albedoAlphaTex!,
      normalDepth: this.normalDepthTex!,
      ormSss: this.ormSssTex!,
      canopyVis: this.canopyVisTex!,
      canopyVoxelStore: this.canopyVoxelStore!,
      atlasSize: this.atlasSize,
      mipCount: this.mipCount,
      format: this.format
    };
  }

  /**
   * Reserves immutable handles for a deferred in-frame upload without allocating or
   * mutating GPU textures until the coordinator's next frame executes.
   */
  reservePendingLayers(
    entries: readonly Omit<OctahedralImpostorHandle, "layerIndex" | "mipCount">[],
    gridSize: number,
    cellSize: number,
    preferredFormat: OctahedralImpostorAtlasFormat
  ): readonly OctahedralImpostorHandle[] {
    if (this.destroyed) {
      throw new Error("OctahedralImpostorAtlas is destroyed");
    }
    if (entries.length === 0) {
      return [];
    }
    if (!Number.isInteger(gridSize) || gridSize < 2 || gridSize > 32) {
      throw new RangeError(`Impostor gridSize must be an integer in [2, 32]; got ${gridSize}`);
    }
    if (!Number.isInteger(cellSize) || cellSize < 16 || (cellSize & (cellSize - 1)) !== 0) {
      throw new RangeError(`Impostor cellSize must be a power of two >= 16; got ${cellSize}`);
    }
    const requestedSize = gridSize * cellSize;
    if (requestedSize > this.device.limits.maxTextureDimension2D) {
      throw new RangeError(
        `Impostor atlas size ${requestedSize} exceeds device maxTextureDimension2D (${this.device.limits.maxTextureDimension2D})`
      );
    }
    const baseLayer = this.layers.length + this.pendingReservedLayers;
    const requiredLayers = baseLayer + entries.length;
    if (requiredLayers > this.device.limits.maxTextureArrayLayers) {
      throw new RangeError(
        `Impostor layer count ${requiredLayers} exceeds device maxTextureArrayLayers (${this.device.limits.maxTextureArrayLayers})`
      );
    }
    if (this.albedoAlphaTex !== undefined) {
      if (requestedSize !== this.atlasSize || gridSize !== this.gridSize) {
        throw new RangeError(
          `OctahedralImpostorAtlas already initialized at ${this.gridSize}x${this.gridSize} (${this.atlasSize}px); cannot mix ${gridSize}x${gridSize} (${requestedSize}px) in the same array`
        );
      }
    } else if (this.pendingReservedLayers > 0) {
      if (gridSize !== this.pendingGridSize || cellSize !== this.pendingCellSize) {
        throw new RangeError(
          `OctahedralImpostorAtlas already has pending layers at ${this.pendingGridSize}x${this.pendingGridSize} (${this.pendingCellSize}px); cannot mix ${gridSize}x${gridSize} (${cellSize}px)`
        );
      }
    } else {
      this.pendingGridSize = gridSize;
      this.pendingCellSize = cellSize;
      this.pendingFormat = preferredFormat;
    }
    const resolvedMipCount =
      this.albedoAlphaTex !== undefined ? this.mipCount : mipLevelCount(requestedSize, cellSize);
    const handles: OctahedralImpostorHandle[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      handles.push(
        Object.freeze({
          ...entry,
          gridSize,
          cellSize,
          mipCount: resolvedMipCount,
          layerIndex: baseLayer + i,
          center: Object.freeze([...entry.center] as [number, number, number]),
          subsurfaceColor: Object.freeze([...entry.subsurfaceColor] as [number, number, number])
        })
      );
    }
    this.pendingReservedLayers += handles.length;
    return handles;
  }

  /** Commits a previously reserved handle into `this.layers` inside `command` (rolls back on abort). */
  commitReservedLayer(handle: OctahedralImpostorHandle, command: GPUCommandContext): void {
    if (this.destroyed) {
      throw new Error("OctahedralImpostorAtlas is destroyed");
    }
    if (handle.layerIndex !== this.layers.length) {
      throw new RangeError(
        `Reserved impostor layer ${handle.layerIndex} committed out of order (expected ${this.layers.length})`
      );
    }
    const prevDirty = this.canopyVolumeDirty;
    this.layers.push(handle);
    this.pendingReservedLayers = Math.max(0, this.pendingReservedLayers - 1);
    if (this.pendingReservedLayers === 0) {
      this.pendingGridSize = undefined;
      this.pendingCellSize = undefined;
      this.pendingFormat = undefined;
    }
    this.uploadLayerMeta(handle, command);
    this.canopyVolumeDirty = true;
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        if (this.layers[handle.layerIndex] === handle) {
          this.layers.length = handle.layerIndex;
          this.pendingReservedLayers++;
          this.canopyVolumeDirty = prevDirty;
        }
      },
      failed: () => {}
    });
  }

  /** Allocates the next layer index and writes its 64-byte GPU metadata entry. */
  registerLayer(
    entry: Omit<OctahedralImpostorHandle, "layerIndex">,
    command?: GPUCommandContext,
    preferredFormat?: OctahedralImpostorAtlasFormat
  ): OctahedralImpostorHandle {
    const layerIndex = this.layers.length;
    this.ensureLayerCapacity(layerIndex + 1, entry.gridSize, entry.cellSize, preferredFormat, command);
    const prevDirty = this.canopyVolumeDirty;
    const handle: OctahedralImpostorHandle = Object.freeze({
      ...entry,
      mipCount: this.mipCount,
      layerIndex,
      center: Object.freeze([...entry.center] as [number, number, number]),
      subsurfaceColor: Object.freeze([...entry.subsurfaceColor] as [number, number, number])
    });
    this.layers.push(handle);
    this.uploadLayerMeta(handle, command);
    this.canopyVolumeDirty = true;
    if (command !== undefined) {
      command.observeSubmission({
        submitted: () => {},
        aborted: () => {
          if (this.layers[layerIndex] === handle) {
            this.layers.length = layerIndex;
            this.canopyVolumeDirty = prevDirty;
          }
        },
        failed: () => {}
      });
    }
    return handle;
  }

  /** Refreshes the 64-byte GPU metadata entry for an existing layer handle. */
  updateLayerMeta(entry: OctahedralImpostorHandle, command?: GPUCommandContext): void {
    if (this.destroyed || entry.layerIndex < 0 || entry.layerIndex >= this.layers.length) {
      return;
    }
    const prev = this.layers[entry.layerIndex]!;
    const prevDirty = this.canopyVolumeDirty;
    this.layers[entry.layerIndex] = entry;
    this.uploadLayerMeta(entry, command);
    this.canopyVolumeDirty = true;
    if (command !== undefined) {
      command.observeSubmission({
        submitted: () => {},
        aborted: () => {
          if (this.layers[entry.layerIndex] === entry) {
            this.layers[entry.layerIndex] = prev;
            this.canopyVolumeDirty = prevDirty;
          }
        },
        failed: () => {}
      });
    }
  }

  getLayer(layerIndex: number): OctahedralImpostorHandle | undefined {
    return this.layers[layerIndex];
  }

  /** Internal read-only view of backing 2D-array textures and voxel store for offline readback. */
  getBackingTextures(): {
    readonly albedoAlpha: GPUTexture;
    readonly normalDepth: GPUTexture;
    readonly ormSss: GPUTexture;
    readonly canopyVis: GPUTexture;
    readonly canopyVoxelStore: GPUBuffer;
    readonly atlasSize: number;
    readonly mipCount: number;
    readonly format: OctahedralImpostorAtlasFormat;
  } | null {
    if (
      this.destroyed ||
      !this.albedoAlphaTex ||
      !this.normalDepthTex ||
      !this.ormSssTex ||
      !this.canopyVisTex ||
      !this.canopyVoxelStore
    ) {
      return null;
    }
    return {
      albedoAlpha: this.albedoAlphaTex,
      normalDepth: this.normalDepthTex,
      ormSss: this.ormSssTex,
      canopyVis: this.canopyVisTex,
      canopyVoxelStore: this.canopyVoxelStore,
      atlasSize: this.atlasSize,
      mipCount: this.mipCount,
      format: this.format
    };
  }

  /** Updates the `geometry_record_index -> impostorLayerIndex` lookup table (4 B/asset). */
  syncGeometryLayerMapping(
    assetCount: number,
    mapping: ReadonlyMap<number, number>,
    command?: GPUCommandContext
  ): void {
    if (this.destroyed) {
      return;
    }
    const needed = Math.max(4, assetCount);
    let resized = false;
    if (needed > this.geometryToLayerCapacity || this.geometryToLayerBuffer === undefined) {
      const oldBuf = this.geometryToLayerBuffer;
      const oldCap = this.geometryToLayerCapacity;
      const oldCpu = this.geometryToLayerCpu;
      const nextCap = Math.max(needed, this.geometryToLayerCapacity * 2, 16);
      const nextCpu = new Int32Array(nextCap);
      nextCpu.fill(-1);
      if (this.geometryToLayerCpu.length > 0) {
        nextCpu.set(this.geometryToLayerCpu);
      }
      this.geometryToLayerCpu = nextCpu;
      this.geometryToLayerCapacity = nextCap;
      const bytes = nextCap * 4;
      const nextBuf = this.device.createBuffer({
        label: "OctahedralImpostorAtlas/geometryToLayer",
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.geometryToLayerBuffer = nextBuf;
      this.trackResource(
        nextBuf,
        this.accounting.created(
          {
            kind: "buffer",
            category: "resident",
            owner: "OctahedralImpostorAtlas",
            bytes,
            label: "OctahedralImpostorAtlas/geometryToLayer"
          },
          nextBuf
        )
      );
      if (command !== undefined) {
        command.observeSubmission({
          submitted: (fence) => {
            if (oldBuf !== undefined) {
              const gate = this.chainFence(fence);
              this.retireResourcesAfterFence([oldBuf], gate);
            }
            this.noteSubmittedFence(fence);
          },
          aborted: () => {
            if (this.geometryToLayerBuffer === nextBuf) {
              this.geometryToLayerBuffer = oldBuf;
              this.geometryToLayerCapacity = oldCap;
              this.geometryToLayerCpu = oldCpu;
              this.geometryMapDirty = true;
            }
            this.destroyTracked(nextBuf);
          },
          failed: () => {}
        });
      } else if (oldBuf !== undefined) {
        const drain =
          typeof this.device.queue.onSubmittedWorkDone === "function"
            ? this.device.queue.onSubmittedWorkDone()
            : Promise.resolve();
        this.retireResourcesAfterFence([oldBuf], this.chainFence(drain));
      }
      resized = true;
    }

    let changed = resized;
    for (let i = 0; i < needed; i++) {
      const desired = mapping.get(i) ?? -1;
      if (this.geometryToLayerCpu[i] !== desired) {
        this.geometryToLayerCpu[i] = desired;
        changed = true;
      }
    }
    if (changed || this.geometryMapDirty) {
      if (command !== undefined) {
        const slice = command.allocateStagingSlice(this.geometryToLayerCpu, 4);
        command.copyBufferToBuffer(
          slice.buffer,
          slice.offset,
          this.geometryToLayerBuffer!,
          0,
          this.geometryToLayerCpu.byteLength
        );
      } else {
        writeGpuBuffer(
          this.device.queue,
          "OctahedralImpostorAtlas/geometryToLayer",
          this.geometryToLayerBuffer!,
          0,
          this.geometryToLayerCpu.buffer,
          this.geometryToLayerCpu.byteOffset,
          this.geometryToLayerCpu.byteLength
        );
      }
      this.geometryMapDirty = false;
      this.canopyVolumeDirty = true;
    }
    if (command !== undefined && this.layers.length > 0 && this.canopyVoxelStore !== undefined && this.canopyVolumeDirty) {
      this.rebuildCanopyVolumeBuffer(command);
    }
  }

  /**
   * Rebuilds the single packed `canopyVolumeBuffer` consumed by NativeSurface at
   * Group 1 `@binding(25)`. When `target` is a `GPUCommandContext`, prefix upload and voxel
   * copy both encode transactionally inside the caller's command (zero private submit, fence-safe
   * old-buffer retirement, abort rollback). Standalone calls without an encoder submit under
   * the classified `"OctahedralImpostorAtlas/canopy-volume"` tool owner.
   */
  rebuildCanopyVolumeBuffer(target?: GPUCommandContext | GPUCommandEncoder): void {
    if (this.destroyed || this.layers.length === 0 || this.canopyVoxelStore === undefined) {
      return;
    }
    const command = isCommandContext(target) ? target : undefined;
    const externalEncoder: GPUCommandEncoder | undefined = command
      ? command.gpu_encoder
      : (target as GPUCommandEncoder | undefined);
    const layerCount = this.layers.length;
    const geomMapCount = Math.max(this.geometryToLayerCapacity, 16);
    const prefixWords = CANOPY_VOLUME_HEADER_WORDS + geomMapCount + layerCount * 4;
    const voxelWords = layerCount * CANOPY_VOLUME_WORDS_PER_LAYER;
    const totalBytes = (prefixWords + voxelWords) * 4;

    if (this.canopyVolumeBuf === undefined || totalBytes > this.canopyVolumeBytes) {
      const oldBuf = this.canopyVolumeBuf;
      const oldBytes = this.canopyVolumeBytes;
      const allocBytes = Math.max(totalBytes, this.canopyVolumeBytes * 2);
      const nextBuf = this.device.createBuffer({
        label: "OctahedralImpostorAtlas/canopyVolumePacked",
        size: allocBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.canopyVolumeBuf = nextBuf;
      this.canopyVolumeBytes = allocBytes;
      this.trackResource(
        nextBuf,
        this.accounting.created(
          {
            kind: "buffer",
            category: "resident",
            owner: "OctahedralImpostorAtlas",
            bytes: allocBytes,
            label: "OctahedralImpostorAtlas/canopyVolumePacked"
          },
          nextBuf
        )
      );
      if (command !== undefined) {
        command.observeSubmission({
          submitted: (fence) => {
            if (oldBuf !== undefined) {
              this.retireResourcesAfterFence([oldBuf], this.chainFence(fence));
            }
            this.noteSubmittedFence(fence);
          },
          aborted: () => {
            if (this.canopyVolumeBuf === nextBuf) {
              this.canopyVolumeBuf = oldBuf;
              this.canopyVolumeBytes = oldBytes;
              this.canopyVolumeDirty = true;
            }
            this.destroyTracked(nextBuf);
          },
          failed: () => {}
        });
      } else if (oldBuf !== undefined) {
        const drain =
          typeof this.device.queue.onSubmittedWorkDone === "function"
            ? this.device.queue.onSubmittedWorkDone()
            : Promise.resolve();
        this.retireResourcesAfterFence([oldBuf], this.chainFence(drain));
      }
    }

    const prefixU32 = new Uint32Array(prefixWords);
    const prefixI32 = new Int32Array(prefixU32.buffer);
    const prefixF32 = new Float32Array(prefixU32.buffer);

    prefixU32[0] = layerCount >>> 0;
    prefixU32[1] = geomMapCount >>> 0;
    prefixU32[2] = CANOPY_VOLUME_GRID_DIM >>> 0;
    prefixU32[3] = 1;

    prefixI32.fill(-1, CANOPY_VOLUME_HEADER_WORDS, CANOPY_VOLUME_HEADER_WORDS + geomMapCount);
    if (this.geometryToLayerCpu.length > 0) {
      const copyCount = Math.min(geomMapCount, this.geometryToLayerCpu.length);
      prefixI32.set(this.geometryToLayerCpu.subarray(0, copyCount), CANOPY_VOLUME_HEADER_WORDS);
    }

    const metaBase = CANOPY_VOLUME_HEADER_WORDS + geomMapCount;
    for (let i = 0; i < layerCount; i++) {
      const layer = this.layers[i]!;
      const off = metaBase + i * 4;
      prefixF32[off + 0] = layer.center[0];
      prefixF32[off + 1] = layer.center[1];
      prefixF32[off + 2] = layer.center[2];
      prefixF32[off + 3] = layer.radius;
    }

    if (command !== undefined) {
      const slice = command.allocateStagingSlice(prefixU32, 4);
      command.copyBufferToBuffer(slice.buffer, slice.offset, this.canopyVolumeBuf, 0, prefixU32.byteLength);
      command.copyBufferToBuffer(
        this.canopyVoxelStore,
        0,
        this.canopyVolumeBuf,
        prefixWords * 4,
        voxelWords * 4
      );
      const prevDirty = this.canopyVolumeDirty;
      this.canopyVolumeDirty = false;
      command.observeSubmission({
        submitted: () => {},
        aborted: () => {
          this.canopyVolumeDirty = prevDirty || true;
        },
        failed: () => {}
      });
      return;
    }

    writeGpuBuffer(
      this.device.queue,
      "OctahedralImpostorAtlas/canopyVolumePrefix",
      this.canopyVolumeBuf,
      0,
      prefixU32.buffer,
      prefixU32.byteOffset,
      prefixU32.byteLength
    );

    const ownEncoder = externalEncoder === undefined;
    const enc =
      externalEncoder ??
      this.device.createCommandEncoder({
        label: "OctahedralImpostorAtlas/canopy-volume"
      });
    enc.copyBufferToBuffer(
      this.canopyVoxelStore,
      0,
      this.canopyVolumeBuf,
      prefixWords * 4,
      voxelWords * 4
    );
    if (ownEncoder) {
      submitGpuCommands(this.device, "OctahedralImpostorAtlas/canopy-volume", [enc.finish()]);
      if (typeof this.device.queue.onSubmittedWorkDone === "function") {
        this.noteSubmittedFence(this.device.queue.onSubmittedWorkDone());
      }
    }
    this.canopyVolumeDirty = false;
  }

  get bindings(): OctahedralImpostorAtlasBindings | null {
    if (this.destroyed || this.albedoAlphaView === undefined || this.layers.length === 0) {
      return null;
    }
    if (this.geometryToLayerBuffer === undefined) {
      this.syncGeometryLayerMapping(16, new Map());
    }
    const canopyBuf = this.canopyVolumeBuffer!;
    return {
      albedoAlphaView: this.albedoAlphaView,
      normalDepthView: this.normalDepthView!,
      ormSssView: this.ormSssView!,
      canopyVisView: this.canopyVisView!,
      sampler: this.sampler!,
      metaBuffer: this.metaBuffer!,
      geometryToLayerBuffer: this.geometryToLayerBuffer!,
      canopyVolumeBuffer: canopyBuf,
      layerCount: this.layers.length,
      atlasSize: this.atlasSize,
      mipCount: this.mipCount
    };
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    const active: Array<GPUTexture | GPUBuffer | undefined> = [
      this.albedoAlphaTex,
      this.normalDepthTex,
      this.ormSssTex,
      this.canopyVisTex,
      this.metaBuffer,
      this.geometryToLayerBuffer,
      this.canopyVoxelStore,
      this.canopyVolumeBuf
    ];
    for (const resource of active) {
      if (resource !== undefined && !this.retiringResources.has(resource)) {
        this.destroyTracked(resource);
      }
    }
    this.layers.length = 0;
    this.pendingReservedLayers = 0;
    this.pendingGridSize = undefined;
    this.pendingCellSize = undefined;
    this.pendingFormat = undefined;
    this.albedoAlphaTex = undefined;
    this.normalDepthTex = undefined;
    this.ormSssTex = undefined;
    this.canopyVisTex = undefined;
    this.albedoAlphaView = undefined;
    this.normalDepthView = undefined;
    this.ormSssView = undefined;
    this.canopyVisView = undefined;
    this.sampler = undefined;
    this.metaBuffer = undefined;
    this.geometryToLayerBuffer = undefined;
    this.canopyVoxelStore = undefined;
    this.canopyVolumeBuf = undefined;
    this.canopyVolumeBytes = 0;
    this.canopyVolumeDirty = false;
    this.layerCapacity = 0;
    this.geometryToLayerCapacity = 0;
  }

  private trackResource(resource: GPUTexture | GPUBuffer, handle: ResourceHandle): void {
    this.resourceHandles.set(resource, handle);
  }

  private destroyTracked(resource: GPUTexture | GPUBuffer): void {
    this.retiringResources.delete(resource);
    const handle = this.resourceHandles.get(resource);
    if (handle !== undefined) {
      this.resourceHandles.delete(resource);
      this.accounting.destroyed(handle);
    }
    resource.destroy();
  }

  private chainFence(fence: Promise<void>): Promise<void> {
    const settled = fence.then(
      () => undefined,
      () => undefined
    );
    return this.lastSubmittedFence !== undefined
      ? Promise.allSettled([this.lastSubmittedFence, settled]).then(() => undefined)
      : settled;
  }

  private retireResourcesAfterFence(
    resources: readonly (GPUTexture | GPUBuffer)[],
    fence: Promise<void>
  ): void {
    for (const res of resources) {
      this.retiringResources.add(res);
      const handle = this.resourceHandles.get(res);
      if (handle !== undefined) {
        this.accounting.setRetired(handle, true);
      }
    }
    const finish = (): void => {
      for (const res of resources) {
        if (this.resourceHandles.has(res) || this.retiringResources.has(res)) {
          this.destroyTracked(res);
        }
      }
    };
    void fence.then(finish, finish);
  }

  private createArrayTexture(label: string, layers: number): GPUTexture {
    const tex = this.device.createTexture({
      label,
      size: [this.atlasSize, this.atlasSize, layers],
      mipLevelCount: this.mipCount,
      format: this.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
    });
    const bytes = textureArrayBytes(this.atlasSize, layers, this.mipCount, this.format);
    this.trackResource(
      tex,
      this.accounting.created(
        {
          kind: "texture",
          category: "resident",
          owner: "OctahedralImpostorAtlas",
          bytes,
          label
        },
        tex
      )
    );
    return tex;
  }

  private createVoxelStore(layers: number): GPUBuffer {
    const bytes = layers * CANOPY_VOLUME_BYTES_PER_LAYER;
    const buf = this.device.createBuffer({
      label: "OctahedralImpostorAtlas/canopyVoxelStore",
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    this.trackResource(
      buf,
      this.accounting.created(
        {
          kind: "buffer",
          category: "resident",
          owner: "OctahedralImpostorAtlas",
          bytes,
          label: "OctahedralImpostorAtlas/canopyVoxelStore"
        },
        buf
      )
    );
    return buf;
  }

  private createMetaBuffer(layers: number): GPUBuffer {
    const metaBytes = layers * IMPOSTOR_META_STRIDE;
    const buf = this.device.createBuffer({
      label: "OctahedralImpostorAtlas/meta",
      size: metaBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
    this.trackResource(
      buf,
      this.accounting.created(
        {
          kind: "buffer",
          category: "resident",
          owner: "OctahedralImpostorAtlas",
          bytes: metaBytes,
          label: "OctahedralImpostorAtlas/meta"
        },
        buf
      )
    );
    return buf;
  }

  private allocateArrays(layers: number, command?: GPUCommandContext): void {
    this.layerCapacity = layers;
    const alb = this.createArrayTexture("OctahedralImpostorAtlas/albedoAlpha", layers);
    const nd = this.createArrayTexture("OctahedralImpostorAtlas/normalDepth", layers);
    const orm = this.createArrayTexture("OctahedralImpostorAtlas/ormSss", layers);
    const vis = this.createArrayTexture("OctahedralImpostorAtlas/canopyVis", layers);
    const voxels = this.createVoxelStore(layers);
    const meta = this.createMetaBuffer(layers);
    this.albedoAlphaTex = alb;
    this.normalDepthTex = nd;
    this.ormSssTex = orm;
    this.canopyVisTex = vis;
    this.canopyVoxelStore = voxels;
    this.metaBuffer = meta;
    this.refreshViews();
    this.sampler ??= this.device.createSampler({
      label: "OctahedralImpostorAtlas/linearClamp",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "linear"
    });
    if (command !== undefined) {
      command.observeSubmission({
        submitted: (fence) => this.noteSubmittedFence(fence),
        aborted: () => {
          if (this.albedoAlphaTex === alb) {
            this.albedoAlphaTex = undefined;
            this.normalDepthTex = undefined;
            this.ormSssTex = undefined;
            this.canopyVisTex = undefined;
            this.canopyVoxelStore = undefined;
            this.metaBuffer = undefined;
            this.albedoAlphaView = undefined;
            this.normalDepthView = undefined;
            this.ormSssView = undefined;
            this.canopyVisView = undefined;
            this.layerCapacity = 0;
          }
          for (const res of [alb, nd, orm, vis, voxels, meta]) {
            this.destroyTracked(res);
          }
        },
        failed: () => {}
      });
    }
  }

  private growArrays(nextLayers: number, command?: GPUCommandContext): void {
    const oldLayers = this.layerCapacity;
    const oldAlb = this.albedoAlphaTex!;
    const oldNd = this.normalDepthTex!;
    const oldOrm = this.ormSssTex!;
    const oldVis = this.canopyVisTex!;
    const oldVoxels = this.canopyVoxelStore!;
    const oldMeta = this.metaBuffer!;
    const oldDirty = this.canopyVolumeDirty;

    const nextAlb = this.createArrayTexture("OctahedralImpostorAtlas/albedoAlpha", nextLayers);
    const nextNd = this.createArrayTexture("OctahedralImpostorAtlas/normalDepth", nextLayers);
    const nextOrm = this.createArrayTexture("OctahedralImpostorAtlas/ormSss", nextLayers);
    const nextVis = this.createArrayTexture("OctahedralImpostorAtlas/canopyVis", nextLayers);
    const nextVoxels = this.createVoxelStore(nextLayers);
    const nextMeta = this.createMetaBuffer(nextLayers);

    const enc =
      command !== undefined
        ? command.gpu_encoder
        : this.device.createCommandEncoder({ label: "OctahedralImpostorAtlas/grow" });
    let dim = this.atlasSize;
    for (let mip = 0; mip < this.mipCount; mip++) {
      enc.copyTextureToTexture({ texture: oldAlb, mipLevel: mip }, { texture: nextAlb, mipLevel: mip }, [
        dim,
        dim,
        oldLayers
      ]);
      enc.copyTextureToTexture({ texture: oldNd, mipLevel: mip }, { texture: nextNd, mipLevel: mip }, [
        dim,
        dim,
        oldLayers
      ]);
      enc.copyTextureToTexture({ texture: oldOrm, mipLevel: mip }, { texture: nextOrm, mipLevel: mip }, [
        dim,
        dim,
        oldLayers
      ]);
      enc.copyTextureToTexture({ texture: oldVis, mipLevel: mip }, { texture: nextVis, mipLevel: mip }, [
        dim,
        dim,
        oldLayers
      ]);
      dim = Math.max(1, dim >> 1);
    }
    enc.copyBufferToBuffer(oldVoxels, 0, nextVoxels, 0, oldLayers * CANOPY_VOLUME_BYTES_PER_LAYER);
    if (this.layers.length > 0) {
      enc.copyBufferToBuffer(oldMeta, 0, nextMeta, 0, this.layers.length * IMPOSTOR_META_STRIDE);
    }

    this.layerCapacity = nextLayers;
    this.albedoAlphaTex = nextAlb;
    this.normalDepthTex = nextNd;
    this.ormSssTex = nextOrm;
    this.canopyVisTex = nextVis;
    this.canopyVoxelStore = nextVoxels;
    this.metaBuffer = nextMeta;
    this.refreshViews();
    this.canopyVolumeDirty = true;

    const oldResources: readonly (GPUTexture | GPUBuffer)[] = [
      oldAlb,
      oldNd,
      oldOrm,
      oldVis,
      oldVoxels,
      oldMeta
    ];

    if (command !== undefined) {
      command.observeSubmission({
        submitted: (fence) => {
          const gate = this.chainFence(fence);
          this.noteSubmittedFence(fence);
          this.retireResourcesAfterFence(oldResources, gate);
        },
        aborted: () => {
          if (this.albedoAlphaTex === nextAlb) {
            this.layerCapacity = oldLayers;
            this.albedoAlphaTex = oldAlb;
            this.normalDepthTex = oldNd;
            this.ormSssTex = oldOrm;
            this.canopyVisTex = oldVis;
            this.canopyVoxelStore = oldVoxels;
            this.metaBuffer = oldMeta;
            this.canopyVolumeDirty = oldDirty;
            this.refreshViews();
          }
          for (const res of [nextAlb, nextNd, nextOrm, nextVis, nextVoxels, nextMeta]) {
            this.destroyTracked(res);
          }
        },
        failed: () => {}
      });
      return;
    }

    submitGpuCommands(this.device, "OctahedralImpostorAtlas/grow", [enc.finish()]);
    const submitFence =
      typeof this.device.queue.onSubmittedWorkDone === "function"
        ? this.device.queue.onSubmittedWorkDone()
        : Promise.resolve();
    const gate = this.chainFence(submitFence);
    this.noteSubmittedFence(submitFence);
    this.retireResourcesAfterFence(oldResources, gate);
  }

  private refreshViews(): void {
    const desc: GPUTextureViewDescriptor = {
      dimension: "2d-array",
      baseMipLevel: 0,
      mipLevelCount: this.mipCount,
      baseArrayLayer: 0,
      arrayLayerCount: this.layerCapacity
    };
    this.albedoAlphaView = this.albedoAlphaTex!.createView(desc);
    this.normalDepthView = this.normalDepthTex!.createView(desc);
    this.ormSssView = this.ormSssTex!.createView(desc);
    this.canopyVisView = this.canopyVisTex!.createView(desc);
  }

  private uploadLayerMeta(entry: OctahedralImpostorHandle, command?: GPUCommandContext): void {
    const data = new Float32Array(IMPOSTOR_META_STRIDE / 4);
    data[0] = entry.center[0];
    data[1] = entry.center[1];
    data[2] = entry.center[2];
    data[3] = entry.radius;

    data[4] = entry.gridSize;
    data[5] = entry.cellSize;
    data[6] = entry.mipCount;
    data[7] = entry.alphaCutoff;

    data[8] = entry.subsurfaceColor[0];
    data[9] = entry.subsurfaceColor[1];
    data[10] = entry.subsurfaceColor[2];
    data[11] = entry.subsurfaceWeight;

    data[12] = entry.subsurfacePower;
    data[13] = entry.subsurfaceThickness;
    data[14] = entry.depthScale;
    data[15] = 0;

    if (command !== undefined) {
      const slice = command.allocateStagingSlice(data, 4);
      command.copyBufferToBuffer(
        slice.buffer,
        slice.offset,
        this.metaBuffer!,
        entry.layerIndex * IMPOSTOR_META_STRIDE,
        IMPOSTOR_META_STRIDE
      );
      return;
    }

    writeGpuBuffer(
      this.device.queue,
      "OctahedralImpostorAtlas/meta",
      this.metaBuffer!,
      entry.layerIndex * IMPOSTOR_META_STRIDE,
      data.buffer,
      data.byteOffset,
      data.byteLength
    );
  }
}

function isCommandContext(target: GPUCommandContext | GPUCommandEncoder | undefined): target is GPUCommandContext {
  return target !== undefined && (target as GPUCommandContext).isGPUCommandContext === true;
}
