import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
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
  private readonly handles: ResourceHandle[] = [];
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
    return this.layers.length > 0;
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
   * with the requested `(gridSize, cellSize)` layout.
   */
  ensureLayerCapacity(
    requiredLayers: number,
    gridSize = this.gridSize,
    cellSize = this.cellSize,
    preferredFormat?: OctahedralImpostorAtlasFormat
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
      this.allocateArrays(Math.max(4, requiredLayers));
    } else if (requestedSize !== this.atlasSize || gridSize !== this.gridSize) {
      throw new RangeError(
        `OctahedralImpostorAtlas already initialized at ${this.gridSize}x${this.gridSize} (${this.atlasSize}px); cannot mix ${gridSize}x${gridSize} (${requestedSize}px) in the same array`
      );
    } else if (requiredLayers > this.layerCapacity) {
      const nextCap = Math.min(
        this.device.limits.maxTextureArrayLayers,
        Math.max(requiredLayers, this.layerCapacity * 2)
      );
      this.growArrays(nextCap);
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

  /** Allocates the next layer index and writes its 64-byte GPU metadata entry. */
  registerLayer(entry: Omit<OctahedralImpostorHandle, "layerIndex">): OctahedralImpostorHandle {
    const layerIndex = this.layers.length;
    this.ensureLayerCapacity(layerIndex + 1, entry.gridSize, entry.cellSize);
    const handle: OctahedralImpostorHandle = Object.freeze({
      ...entry,
      mipCount: this.mipCount,
      layerIndex,
      center: Object.freeze([...entry.center] as [number, number, number]),
      subsurfaceColor: Object.freeze([...entry.subsurfaceColor] as [number, number, number])
    });
    this.layers.push(handle);
    this.uploadLayerMeta(handle);
    this.canopyVolumeDirty = true;
    return handle;
  }

  /** Refreshes the 64-byte GPU metadata entry for an existing layer handle. */
  updateLayerMeta(entry: OctahedralImpostorHandle): void {
    if (this.destroyed || entry.layerIndex < 0 || entry.layerIndex >= this.layers.length) {
      return;
    }
    this.layers[entry.layerIndex] = entry;
    this.uploadLayerMeta(entry);
    this.canopyVolumeDirty = true;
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
  syncGeometryLayerMapping(assetCount: number, mapping: ReadonlyMap<number, number>): void {
    if (this.destroyed) {
      return;
    }
    const needed = Math.max(4, assetCount);
    let resized = false;
    if (needed > this.geometryToLayerCapacity || this.geometryToLayerBuffer === undefined) {
      const nextCap = Math.max(needed, this.geometryToLayerCapacity * 2, 16);
      const nextCpu = new Int32Array(nextCap);
      nextCpu.fill(-1);
      if (this.geometryToLayerCpu.length > 0) {
        nextCpu.set(this.geometryToLayerCpu);
      }
      this.geometryToLayerCpu = nextCpu;
      this.geometryToLayerCapacity = nextCap;
      this.geometryToLayerBuffer?.destroy();
      const bytes = nextCap * 4;
      this.geometryToLayerBuffer = this.device.createBuffer({
        label: "OctahedralImpostorAtlas/geometryToLayer",
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.handles.push(
        this.accounting.created(
          {
            kind: "buffer",
            category: "resident",
            owner: "OctahedralImpostorAtlas",
            bytes,
            label: "OctahedralImpostorAtlas/geometryToLayer"
          },
          this.geometryToLayerBuffer
        )
      );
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
      this.device.queue.writeBuffer(
        this.geometryToLayerBuffer!,
        0,
        this.geometryToLayerCpu.buffer,
        this.geometryToLayerCpu.byteOffset,
        this.geometryToLayerCpu.byteLength
      );
      this.geometryMapDirty = false;
      this.canopyVolumeDirty = true;
    }
  }

  /**
   * Rebuilds the single packed `canopyVolumeBuffer` consumed by NativeSurface at
   * Group 1 `@binding(25)`. If `encoder` is supplied, encodes the GPU voxel copy into
   * the caller's command buffer (zero extra submit); otherwise submits immediately.
   */
  rebuildCanopyVolumeBuffer(encoder?: GPUCommandEncoder): void {
    if (this.destroyed || this.layers.length === 0 || this.canopyVoxelStore === undefined) {
      return;
    }
    const layerCount = this.layers.length;
    const geomMapCount = Math.max(this.geometryToLayerCapacity, 16);
    const prefixWords = CANOPY_VOLUME_HEADER_WORDS + geomMapCount + layerCount * 4;
    const voxelWords = layerCount * CANOPY_VOLUME_WORDS_PER_LAYER;
    const totalBytes = (prefixWords + voxelWords) * 4;

    if (this.canopyVolumeBuf === undefined || totalBytes > this.canopyVolumeBytes) {
      const oldBuf = this.canopyVolumeBuf;
      const allocBytes = Math.max(totalBytes, this.canopyVolumeBytes * 2);
      this.canopyVolumeBuf = this.device.createBuffer({
        label: "OctahedralImpostorAtlas/canopyVolumePacked",
        size: allocBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.canopyVolumeBytes = allocBytes;
      this.handles.push(
        this.accounting.created(
          {
            kind: "buffer",
            category: "resident",
            owner: "OctahedralImpostorAtlas",
            bytes: allocBytes,
            label: "OctahedralImpostorAtlas/canopyVolumePacked"
          },
          this.canopyVolumeBuf
        )
      );
      if (oldBuf !== undefined) {
        if (typeof this.device.queue.onSubmittedWorkDone === "function") {
          void this.device.queue.onSubmittedWorkDone().finally(() => oldBuf.destroy());
        } else {
          oldBuf.destroy();
        }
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

    this.device.queue.writeBuffer(
      this.canopyVolumeBuf,
      0,
      prefixU32.buffer,
      prefixU32.byteOffset,
      prefixU32.byteLength
    );

    const ownEncoder = encoder === undefined;
    const enc =
      encoder ??
      this.device.createCommandEncoder({
        label: "OctahedralImpostorAtlas/rebuildCanopyVolume"
      });
    enc.copyBufferToBuffer(
      this.canopyVoxelStore,
      0,
      this.canopyVolumeBuf,
      prefixWords * 4,
      voxelWords * 4
    );
    if (ownEncoder) {
      this.device.queue.submit([enc.finish()]);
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
    this.albedoAlphaTex?.destroy();
    this.normalDepthTex?.destroy();
    this.ormSssTex?.destroy();
    this.canopyVisTex?.destroy();
    this.metaBuffer?.destroy();
    this.geometryToLayerBuffer?.destroy();
    this.canopyVoxelStore?.destroy();
    this.canopyVolumeBuf?.destroy();
    for (const handle of this.handles) {
      this.accounting.destroyed(handle);
    }
    this.handles.length = 0;
    this.layers.length = 0;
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

  private createArrayTexture(label: string, layers: number): GPUTexture {
    const tex = this.device.createTexture({
      label,
      size: [this.atlasSize, this.atlasSize, layers],
      mipLevelCount: this.mipCount,
      format: this.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
    });
    const bytes = textureArrayBytes(this.atlasSize, layers, this.mipCount, this.format);
    this.handles.push(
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
    this.handles.push(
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

  private allocateArrays(layers: number): void {
    this.layerCapacity = layers;
    this.albedoAlphaTex = this.createArrayTexture("OctahedralImpostorAtlas/albedoAlpha", layers);
    this.normalDepthTex = this.createArrayTexture("OctahedralImpostorAtlas/normalDepth", layers);
    this.ormSssTex = this.createArrayTexture("OctahedralImpostorAtlas/ormSss", layers);
    this.canopyVisTex = this.createArrayTexture("OctahedralImpostorAtlas/canopyVis", layers);
    this.canopyVoxelStore = this.createVoxelStore(layers);
    this.refreshViews();
    this.sampler ??= this.device.createSampler({
      label: "OctahedralImpostorAtlas/linearClamp",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "linear"
    });
    const metaBytes = layers * IMPOSTOR_META_STRIDE;
    this.metaBuffer = this.device.createBuffer({
      label: "OctahedralImpostorAtlas/meta",
      size: metaBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.handles.push(
      this.accounting.created(
        {
          kind: "buffer",
          category: "resident",
          owner: "OctahedralImpostorAtlas",
          bytes: metaBytes,
          label: "OctahedralImpostorAtlas/meta"
        },
        this.metaBuffer
      )
    );
  }

  private growArrays(nextLayers: number): void {
    const oldLayers = this.layerCapacity;
    const oldAlb = this.albedoAlphaTex!;
    const oldNd = this.normalDepthTex!;
    const oldOrm = this.ormSssTex!;
    const oldVis = this.canopyVisTex!;
    const oldVoxels = this.canopyVoxelStore!;
    const oldMeta = this.metaBuffer!;

    const nextAlb = this.createArrayTexture("OctahedralImpostorAtlas/albedoAlpha", nextLayers);
    const nextNd = this.createArrayTexture("OctahedralImpostorAtlas/normalDepth", nextLayers);
    const nextOrm = this.createArrayTexture("OctahedralImpostorAtlas/ormSss", nextLayers);
    const nextVis = this.createArrayTexture("OctahedralImpostorAtlas/canopyVis", nextLayers);
    const nextVoxels = this.createVoxelStore(nextLayers);

    const enc = this.device.createCommandEncoder({ label: "OctahedralImpostorAtlas/grow" });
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
    this.device.queue.submit([enc.finish()]);
    const retireOld = () => {
      oldAlb.destroy();
      oldNd.destroy();
      oldOrm.destroy();
      oldVis.destroy();
      oldVoxels.destroy();
      oldMeta.destroy();
    };
    if (typeof this.device.queue.onSubmittedWorkDone === "function") {
      void this.device.queue.onSubmittedWorkDone().finally(retireOld);
    } else {
      retireOld();
    }

    this.layerCapacity = nextLayers;
    this.albedoAlphaTex = nextAlb;
    this.normalDepthTex = nextNd;
    this.ormSssTex = nextOrm;
    this.canopyVisTex = nextVis;
    this.canopyVoxelStore = nextVoxels;
    this.refreshViews();

    const metaBytes = nextLayers * IMPOSTOR_META_STRIDE;
    this.metaBuffer = this.device.createBuffer({
      label: "OctahedralImpostorAtlas/meta",
      size: metaBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.handles.push(
      this.accounting.created(
        {
          kind: "buffer",
          category: "resident",
          owner: "OctahedralImpostorAtlas",
          bytes: metaBytes,
          label: "OctahedralImpostorAtlas/meta"
        },
        this.metaBuffer
      )
    );
    for (const layer of this.layers) {
      this.uploadLayerMeta(layer);
    }
    this.canopyVolumeDirty = true;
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

  private uploadLayerMeta(entry: OctahedralImpostorHandle): void {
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

    this.device.queue.writeBuffer(
      this.metaBuffer!,
      entry.layerIndex * IMPOSTOR_META_STRIDE,
      data.buffer,
      data.byteOffset,
      data.byteLength
    );
  }
}
