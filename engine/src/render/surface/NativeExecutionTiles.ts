import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import { VIEW_GEOMETRY_CONTROL_OFFSETS } from "../../gpu/ViewGeometryAbi.js";
import {
  NativeExecutionBins,
  type NativeExecutionBinsBindings,
  type NativeMicroDispatchArgs
} from "./NativeExecutionBins.js";

export interface NativeExecutionTileFrame {
  readonly width: number;
  readonly height: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly visibility: GPUTexture;
  readonly completion: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly generation: number;
  readonly generationSource?: GPUBuffer;
  readonly microDispatch?: NativeMicroDispatchArgs;
  readonly forceCompact?: boolean;
  readonly microAttrChunkCapacity?: number;
  /** When true, 100% of opaque winners were shaded by HW MRT (0 VisBuffer pixels); skip GPU classify/scatter. */
  readonly skipEncode?: boolean;
}

interface TileAllocation {
  readonly bindingsCache: Array<{ frame: NativeExecutionTileFrame; bindings: NativeExecutionBinsBindings }>;
  readonly bins: NativeExecutionBins;
  readonly publication: GpuNativeMaterialPublication;
  readonly width: number;
  readonly height: number;
  readonly forceCompact: boolean;
  readonly microAttrChunkCapacity: number;
  settings?: GPUBuffer;
  references: number;
}

interface TileSnapshot {
  readonly allocation: TileAllocation;
  readonly bindings: NativeExecutionBinsBindings | null;
  readonly frame: NativeExecutionTileFrame;
}

function computeMicroBinMask(publication: GpuNativeMaterialPublication): readonly [number, number] {
  if (publication.bins.length > 64) {
    return [0xffffffff, 0xffffffff];
  }
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < publication.bins.length; i++) {
    const bin = publication.bins[i]!;
    if (publication.descriptor(bin.programIndex).microVisAttr === true) {
      if (i < 32) {
        lo = (lo | (1 << i)) >>> 0;
      } else {
        hi = (hi | (1 << (i - 32))) >>> 0;
      }
    }
  }
  return [lo, hi];
}

export class NativeExecutionTiles {
  private active: TileSnapshot | null = null;
  private pending: TileSnapshot | null = null;
  private readonly retired = new Set<TileSnapshot>();
  private encoded = false;
  private destroyed = false;
  private lastFence: Promise<void> = Promise.resolve();

  constructor(
    private readonly device: GPUDevice,
    private readonly finalPixel: boolean,
    private readonly graphics?: GraphicsContext,
    _programs?: NativeExecutionTiles
  ) {
    void device.lost.then(() => this.destroy());
  }

  get ready(): Promise<void> {
    return Promise.resolve();
  }

  get prepared(): boolean {
    return this.pending !== null;
  }

  get bins(): NativeExecutionBins {
    if (!this.pending) {
      throw new Error("Native execution Tile product is not prepared");
    }
    return this.pending.allocation.bins;
  }

  get allocatedBytes(): number {
    const allocations = new Set<TileAllocation>();
    for (const snapshot of [this.active, this.pending, ...this.retired]) {
      if (snapshot) {
        allocations.add(snapshot.allocation);
      }
    }
    let bytes = 0;
    for (const allocation of allocations) {
      bytes += allocation.bins.allocatedBytes;
    }
    return bytes;
  }

  private reusable(frame: NativeExecutionTileFrame): TileAllocation | null {
    const allocation = this.active?.allocation;
    return allocation &&
      allocation.width === frame.width &&
      allocation.height === frame.height &&
      allocation.publication === frame.publication &&
      allocation.forceCompact === (frame.forceCompact === true) &&
      allocation.microAttrChunkCapacity === (frame.microAttrChunkCapacity ?? 0)
      ? allocation
      : null;
  }

  async prepare(frame: NativeExecutionTileFrame): Promise<void> {
    await this.ready;
    let bins: NativeExecutionBins | undefined;
    try {
      if (!this.reusable(frame)) {
        const [microBinMaskLo, microBinMaskHi] = computeMicroBinMask(frame.publication);
        bins = new NativeExecutionBins(this.device, {
          graphics: this.graphics,
          width: frame.width,
          height: frame.height,
          bins: frame.publication.bins,
          finalPixel: this.finalPixel,
          forceCompact: frame.forceCompact,
          microAttrChunkCapacity: frame.microAttrChunkCapacity,
          microBinMaskLo,
          microBinMaskHi
        });
        await bins.ready;
      }
      this.prepareNow(frame, bins);
    } catch (error) {
      bins?.destroy();
      throw error;
    }
  }

  prepareNow(frame: NativeExecutionTileFrame, preparedBins?: NativeExecutionBins): void {
    if (this.destroyed || this.pending) {
      throw new Error("Execution Tile owner is stopped or already prepared");
    }
    let allocation = this.reusable(frame);
    const created = allocation === null;
    if (!allocation) {
      const [microBinMaskLo, microBinMaskHi] = computeMicroBinMask(frame.publication);
      const bins =
        preparedBins ??
        new NativeExecutionBins(this.device, {
          graphics: this.graphics,
          width: frame.width,
          height: frame.height,
          bins: frame.publication.bins,
          finalPixel: this.finalPixel,
          forceCompact: frame.forceCompact,
          microAttrChunkCapacity: frame.microAttrChunkCapacity,
          microBinMaskLo,
          microBinMaskHi
        });
      allocation = {
        bins,
        bindingsCache: [],
        width: frame.width,
        height: frame.height,
        publication: frame.publication,
        forceCompact: frame.forceCompact === true,
        microAttrChunkCapacity: frame.microAttrChunkCapacity ?? 0,
        references: 0
      };
    }
    let bindings: NativeExecutionBinsBindings | null = null;
    try {
      if (allocation.bins.plan.mode === "compact") {
        bindings =
          allocation.bindingsCache.find(
            (entry) =>
              entry.frame.visibility === frame.visibility &&
              entry.frame.completion === frame.completion &&
              entry.frame.instances === frame.instances
          )?.bindings ?? null;
        if (bindings === null) {
          bindings = allocation.bins.createBindings(
            {
              visibility: createNativeTextureView(frame.visibility),
              meshletWork: frame.completion,
              frameInstances: frame.instances,
              materialDirectory: frame.publication.data,
              generation: frame.generation
            },
            allocation.settings
          );
          allocation.settings = bindings.settings;
          allocation.bindingsCache.push({ frame, bindings });
          if (allocation.bindingsCache.length > 8) {
            allocation.bins.releaseBindings(allocation.bindingsCache.shift()!.bindings);
          }
        }
        allocation.bins.updateGeneration(bindings, frame.generation);
      }
      allocation.references++;
      this.pending = { allocation, bindings, frame };
      this.encoded = false;
    } catch (error) {
      if (created) {
        this.destroyAllocation(allocation);
      }
      throw error;
    }
  }

  encode(encoder: GPUCommandEncoder): void {
    if (!this.pending || this.encoded) {
      throw new Error("Execution Tiles require exactly one encoding");
    }
    const { allocation, bindings, frame } = this.pending;
    if (bindings && !frame.skipEncode) {
      if (frame.generationSource) {
        encoder.copyBufferToBuffer(
          frame.generationSource,
          VIEW_GEOMETRY_CONTROL_OFFSETS.generation,
          bindings.settings,
          16,
          4
        );
      }
      allocation.bins.encode(encoder, bindings, frame.microDispatch);
    }
    this.encoded = true;
  }

  assertEncoded(): void {
    if (!this.pending || !this.encoded) {
      throw new Error("Surface requires the published execution Tile product");
    }
  }

  commit(fence: Promise<void>): void {
    this.assertEncoded();
    if (this.active) {
      this.retire(this.active);
    }
    this.active = this.pending;
    this.pending = null;
    this.lastFence = fence;
    this.encoded = false;
  }

  abort(): void {
    if (this.pending) {
      this.release(this.pending);
      this.pending = null;
    }
    this.encoded = false;
  }

  private destroyAllocation(allocation: TileAllocation): void {
    allocation.bins.destroy();
  }

  private release(snapshot: TileSnapshot): void {
    if (--snapshot.allocation.references === 0) {
      this.destroyAllocation(snapshot.allocation);
    }
    this.retired.delete(snapshot);
  }

  private retire(snapshot: TileSnapshot): void {
    this.retired.add(snapshot);
    void this.lastFence.then(
      () => this.release(snapshot),
      () => this.release(snapshot)
    );
  }

  releaseFrameResources(): void {
    this.abort();
    if (this.active) {
      this.retire(this.active);
      this.active = null;
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.releaseFrameResources();
  }
}
