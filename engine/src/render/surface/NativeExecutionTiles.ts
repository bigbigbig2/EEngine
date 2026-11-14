import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import { NATIVE_TEMPORAL_SEED_VIEW_BYTES } from "../../gpu/FinalPixelAbi.js";
import { VIEW_GEOMETRY_CONTROL_OFFSETS } from "../../gpu/ViewGeometryAbi.js";
import { NATIVE_TEMPORAL_BACKGROUND_WGSL } from "../../shaders/native_temporal_seed.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { NativeExecutionBins, type NativeExecutionBinsBindings } from "./NativeExecutionBins.js";

export interface NativeExecutionTileFrame {
  readonly width: number;
  readonly height: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly visibility: GPUTexture;
  readonly completion: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly generation: number;
  readonly generationSource?: GPUBuffer;
  readonly temporal?: {
    readonly seed: GPUTexture;
    readonly response: GPUTexture;
    readonly identity: GPUTexture;
    readonly view: Uint8Array<ArrayBuffer>;
  };
}

interface TileAllocation {
  readonly bindingsCache: Array<{ frame: NativeExecutionTileFrame; bindings: NativeExecutionBinsBindings }>;
  readonly bins: NativeExecutionBins;
  readonly publication: GpuNativeMaterialPublication;
  readonly width: number;
  readonly height: number;
  readonly temporalView?: GPUBuffer;
  readonly handle?: ResourceHandle;
  settings?: GPUBuffer;
  references: number;
}

interface TileSnapshot {
  readonly allocation: TileAllocation;
  readonly bindings: NativeExecutionBinsBindings | null;
  readonly emptyGroup?: GPUBindGroup;
  readonly frame: NativeExecutionTileFrame;
}

export class NativeExecutionTiles {
  private active: TileSnapshot | null = null;
  private pending: TileSnapshot | null = null;
  private readonly retired = new Set<TileSnapshot>();
  private encoded = false;
  private destroyed = false;
  private lastFence: Promise<void> = Promise.resolve();
  private readonly background?: PreparedComputePipeline;

  constructor(
    private readonly device: GPUDevice,
    private readonly finalPixel: boolean,
    private readonly graphics?: GraphicsContext,
    programs?: NativeExecutionTiles
  ) {
    if (finalPixel) {
      this.background =
        programs?.background ??
        new PreparedComputePipeline(device, {
          label: "NativeExecutionTiles/empty Seed",
          layout: "auto",
          compute: {
            module: device.createShaderModule({ code: NATIVE_TEMPORAL_BACKGROUND_WGSL }),
            entryPoint: "main"
          }
        });
    }
    void device.lost.then(() => this.destroy());
  }

  get ready(): Promise<void> {
    return this.background?.prepare() ?? Promise.resolve();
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
      bytes += allocation.bins.allocatedBytes + (allocation.temporalView?.size ?? 0);
    }
    return bytes;
  }

  private reusable(frame: NativeExecutionTileFrame): TileAllocation | null {
    const allocation = this.active?.allocation;
    return allocation &&
      allocation.width === frame.width &&
      allocation.height === frame.height &&
      allocation.publication === frame.publication
      ? allocation
      : null;
  }

  async prepare(frame: NativeExecutionTileFrame): Promise<void> {
    await this.ready;
    let bins: NativeExecutionBins | undefined;
    try {
      if (!this.reusable(frame)) {
        bins = new NativeExecutionBins(this.device, {
          graphics: this.graphics,
          width: frame.width,
          height: frame.height,
          bins: frame.publication.bins,
          finalPixel: this.finalPixel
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
    if (this.finalPixel !== (frame.temporal !== undefined)) {
      throw new Error("Execution Tile Seed profile mismatch");
    }
    let allocation = this.reusable(frame);
    const created = allocation === null;
    if (!allocation) {
      const bins =
        preparedBins ??
        new NativeExecutionBins(this.device, {
          graphics: this.graphics,
          width: frame.width,
          height: frame.height,
          bins: frame.publication.bins,
          finalPixel: this.finalPixel
        });
      let temporalView: GPUBuffer | undefined;
      try {
        temporalView = this.finalPixel
          ? this.device.createBuffer({
              label: "NativeExecutionTiles/Seed view",
              size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
              usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
            })
          : undefined;
      } catch (error) {
        bins.destroy();
        throw error;
      }
      const handle = temporalView
        ? this.graphics?.resource_accounting.created(
            {
              kind: "buffer",
              owner: "NativeExecutionTiles",
              category: "transient",
              bytes: temporalView.size
            },
            temporalView
          )
        : undefined;
      allocation = {
        bins,
        temporalView,
        handle,
        bindingsCache: [],
        width: frame.width,
        height: frame.height,
        publication: frame.publication,
        references: 0
      };
    }
    let bindings: NativeExecutionBinsBindings | null = null;
    try {
      if (allocation.temporalView) {
        this.device.queue.writeBuffer(allocation.temporalView, 0, frame.temporal!.view);
      }
      if (allocation.bins.plan.mode === "compact") {
        bindings =
          allocation.bindingsCache.find(
            (entry) =>
              entry.frame.visibility === frame.visibility &&
              entry.frame.completion === frame.completion &&
              entry.frame.instances === frame.instances &&
              entry.frame.temporal?.seed === frame.temporal?.seed &&
              entry.frame.temporal?.response === frame.temporal?.response &&
              entry.frame.temporal?.identity === frame.temporal?.identity
          )?.bindings ?? null;
        if (bindings === null) {
          bindings = allocation.bins.createBindings(
            {
              visibility: createNativeTextureView(frame.visibility),
              meshletWork: frame.completion,
              frameInstances: frame.instances,
              materialDirectory: frame.publication.data,
              generation: frame.generation,
              temporal: frame.temporal
                ? {
                    view: allocation.temporalView!,
                    seed: createNativeTextureView(frame.temporal.seed),
                    response: createNativeTextureView(frame.temporal.response),
                    identity: createNativeTextureView(frame.temporal.identity)
                  }
                : undefined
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
      const emptyGroup =
        this.finalPixel && allocation.bins.plan.mode === "empty"
          ? this.device.createBindGroup({
              layout: this.background!.requirePrepared().getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: allocation.temporalView! } },
                { binding: 1, resource: createNativeTextureView(frame.temporal!.seed) },
                { binding: 2, resource: createNativeTextureView(frame.temporal!.response) },
                { binding: 3, resource: createNativeTextureView(frame.temporal!.identity) },
                { binding: 4, resource: createNativeTextureView(frame.visibility) }
              ]
            })
          : undefined;
      allocation.references++;
      this.pending = { allocation, bindings, emptyGroup, frame };
      this.encoded = false;
    } catch (error) {
      if (created) {
        this.destroyAllocation(allocation);
      }
      throw error;
    }
  }

  encode(encoder: GPUCommandEncoder, fused?: {
    readonly pipeline: GPUComputePipeline;
    readonly receiver: GPUBindGroup;
  }): void {
    if (!this.pending || this.encoded) {
      throw new Error("Execution Tiles require exactly one encoding");
    }
    const { allocation, bindings, frame, emptyGroup } = this.pending;
    if (bindings) {
      if (frame.generationSource) {
        encoder.copyBufferToBuffer(
          frame.generationSource,
          VIEW_GEOMETRY_CONTROL_OFFSETS.generation,
          bindings.settings,
          16,
          4
        );
      }
      allocation.bins.encode(encoder, bindings, fused);
    }
    if (emptyGroup) {
      const pass = beginNativeComputePass(encoder, 191, { label: "NativeExecutionTiles/empty Seed" });
      pass.setPipeline(this.background!.requirePrepared());
      pass.setBindGroup(0, emptyGroup);
      pass.dispatchWorkgroups(Math.ceil(frame.width / 8), Math.ceil(frame.height / 8));
      pass.end();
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
    allocation.temporalView?.destroy();
    if (allocation.handle) {
      this.graphics!.resource_accounting.destroyed(allocation.handle);
    }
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
