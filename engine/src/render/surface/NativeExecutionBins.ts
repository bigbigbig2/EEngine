import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { worldHotInstanceGeneration } from "../../gpu/GpuFrameInstanceAbi.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import {
  NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE,
  NATIVE_EXECUTION_BIN_STRIDE,
  NATIVE_EXECUTION_BIN_WORDS,
  NATIVE_EXECUTION_MAX_BINS,
  nativeExecutionClassifyWgsl,
  NATIVE_EXECUTION_FINALIZE_WGSL,
  NATIVE_EXECUTION_SCATTER_WGSL,
  NATIVE_EXECUTION_SHARED_BYTES,
  NATIVE_EXECUTION_WORKGROUP_SIZE,
} from "../../shaders/native/native_execution_bins.js";

export function executionLayouts(_device: GPUDevice, _finalPixel: boolean) {
  const classifyDescriptor: GPUBindGroupLayoutDescriptor = {
    label: "NativeSurface/bins classify layout",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
      ...[2, 3, 4, 5].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "read-only-storage" as const },
      })),
      ...[6, 7].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" as const },
      })),
    ],
  };
  const finalizeDescriptor: GPUBindGroupLayoutDescriptor = {
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
    ],
  };
  const scatterDescriptor: GPUBindGroupLayoutDescriptor = {
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
    ],
  };

  return { classifyDescriptor, finalizeDescriptor, scatterDescriptor };
}

export interface NativeExecutionBin {
  readonly programIndex: number;
  readonly bindingSet: number;
}

export interface NativeExecutionBinsOptions {
  readonly graphics?: GraphicsContext;
  readonly accounting?: ResourceAccounting;
  readonly width: number;
  readonly height: number;
  /** Complete immutable publication directory of unique (program, BindingSet) pairs. */
  readonly bins: readonly NativeExecutionBin[];
  /** May reduce the dispatch dimension for isolated 2D-dispatch tests. */
  readonly maxWorkgroupsPerDimension?: number;
  /** V5 prototype: classify writes only pixels not assigned to a native bin. */
  readonly finalPixel?: boolean;
  readonly window?: readonly [number, number];
  /** Card G.2: force compact mode even with 1 bin so MicroVisAttrInterpolate runs at 100% occupancy. */
  readonly forceCompact?: boolean;
  /** Card G.2: bounded transient MicroVisAttr capacity (in pixels) for chunked indirect dispatch. */
  readonly microAttrChunkCapacity?: number;
  /** Bitmask (bins 0..63) of bins that consume MicroVisAttrInterpolate; 0,0 defaults to all bins. */
  readonly microBinMaskLo?: number;
  readonly microBinMaskHi?: number;
}

export interface NativeExecutionBinsInputs {
  readonly visibility: GPUTextureView;
  readonly meshletWork: GPUBuffer;
  readonly frameInstances: GPUBuffer;
  readonly materialDirectory: GPUBuffer;
  readonly generation: number;
}

export interface NativeExecutionBinsPlan {
  readonly mode: "empty" | "dense" | "compact";
  readonly pixels: number;
  readonly windows: number;
  readonly windowsX: number;
  readonly bankCapacity: number;
  readonly windowTiles: readonly [number, number];
  readonly queueBytes: number;
  readonly scratchBytes: number;
  readonly tileCapacity: number;
  readonly maxGroups: number;
  readonly tiles: readonly [number, number];
  readonly dispatches: number;
  readonly microChunkCapacity: number;
  readonly microChunkCount: number;
  readonly microChunkTableOffset: number;
  readonly scatterIndirectOffset: number;
  readonly activeTilesOffset: number;
}

function uint(value: number, name: string, nonzero = false): void {
  if (!Number.isSafeInteger(value) || value < (nonzero ? 1 : 0) || value >= 0xffffffff) {
    throw new RangeError(`${name} must be a ${nonzero ? "nonzero " : ""}finite u32`);
  }
}

export function nativeExecutionDispatch(count: number, maxGroups: number): readonly [number, number] {
  const x = Math.min(count, maxGroups);
  const y = count === 0 ? 0 : Math.ceil(count / maxGroups);
  if (!Number.isSafeInteger(count) || count < 0 || maxGroups < 1 || y > maxGroups) {
    throw new RangeError("Native execution work exceeds the negotiated 2D dispatch capacity");
  }
  return [x, y];
}

/** Validate the complete working set before creating any resource. No pixel budget truncation. */
export function planNativeExecutionBins(
  limits: Pick<
    GPUSupportedLimits,
    | "maxComputeWorkgroupsPerDimension"
    | "maxBufferSize"
    | "maxStorageBufferBindingSize"
    | "maxComputeWorkgroupSizeX"
    | "maxComputeInvocationsPerWorkgroup"
    | "maxComputeWorkgroupStorageSize"
    | "maxStorageBuffersPerShaderStage"
    | "maxTextureDimension2D"
  >,
  options: NativeExecutionBinsOptions,
): NativeExecutionBinsPlan {
  uint(options.width, "Width", true);
  uint(options.height, "Height", true);
  if (options.width > limits.maxTextureDimension2D || options.height > limits.maxTextureDimension2D) {
    throw new RangeError("Native execution extent exceeds the negotiated texture limit");
  }
  const maxGroups = options.maxWorkgroupsPerDimension ?? limits.maxComputeWorkgroupsPerDimension;
  uint(maxGroups, "Dispatch limit", true);
  if (maxGroups > limits.maxComputeWorkgroupsPerDimension) {
    throw new RangeError("Native execution dispatch limit exceeds the device limit");
  }
  const bins = options.bins.length;
  uint(bins, "Bin count");
  if (bins > NATIVE_EXECUTION_MAX_BINS) {
    throw new RangeError("Queue word count exceeds 16-bit compact execution bin capacity");
  }
  const unique = new Set<string>();
  for (const bin of options.bins) {
    uint(bin.programIndex, "Program index");
    uint(bin.bindingSet, "Binding set");
    const key = `${bin.programIndex}/${bin.bindingSet}`;
    if (unique.has(key)) {
      throw new RangeError("Native execution bins must contain unique program/BindingSet pairs");
    }
    unique.add(key);
  }
  const pixels = options.width * options.height;
  uint(pixels, "Pixel count", true);
  const tileCapacity = Math.ceil(options.width / 8) * Math.ceil(options.height / 8);
  const tiles = nativeExecutionDispatch(tileCapacity, maxGroups);
  const windowTiles: readonly [number, number] =
    options.window === undefined
      ? [Math.ceil(options.width / 8), Math.ceil(options.height / 8)]
      : [Math.ceil(options.window[0] / 8), Math.ceil(options.window[1] / 8)];
  if (windowTiles.some((v) => !Number.isSafeInteger(v) || v < 1)) {
    throw new RangeError("Native window requires a complete work tile");
  }
  const windowsX = Math.ceil(Math.ceil(options.width / 8) / windowTiles[0]);
  const windows = windowsX * Math.ceil(Math.ceil(options.height / 8) / windowTiles[1]);
  const bankCapacity = windowTiles[0] * windowTiles[1];
  const partition = { windows, windowsX, bankCapacity, windowTiles };
  const useCompact = bins > 1 || (bins === 1 && options.forceCompact === true);
  if (!useCompact) {
    nativeExecutionDispatch(Math.ceil(pixels / NATIVE_EXECUTION_WORKGROUP_SIZE), maxGroups);
    return Object.freeze({
      mode: bins === 0 ? "empty" : "dense",
      pixels,
      ...partition,
      queueBytes: 0,
      scratchBytes: 0,
      tileCapacity,
      maxGroups,
      tiles,
      dispatches: 0,
      microChunkCapacity: 0,
      microChunkCount: 0,
      microChunkTableOffset: 0,
      scatterIndirectOffset: 0,
      activeTilesOffset: 0,
    });
  }
  if (
    limits.maxComputeWorkgroupSizeX < NATIVE_EXECUTION_WORKGROUP_SIZE ||
    limits.maxComputeInvocationsPerWorkgroup < NATIVE_EXECUTION_WORKGROUP_SIZE ||
    limits.maxComputeWorkgroupStorageSize < NATIVE_EXECUTION_SHARED_BYTES ||
    limits.maxStorageBuffersPerShaderStage < 6
  ) {
    throw new RangeError(
      "Native execution bins require 64-lane tile classification and six storage bindings",
    );
  }
  const metadataWords = bins * NATIVE_EXECUTION_BIN_WORDS;
  const binMapWords = tileCapacity * NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE;
  const microChunkCapacity =
    options.microAttrChunkCapacity !== undefined && options.microAttrChunkCapacity > 0
      ? options.microAttrChunkCapacity
      : 0;
  const microChunkCount = microChunkCapacity > 0 ? Math.ceil(pixels / microChunkCapacity) : 0;
  const microChunkTableOffset = metadataWords + pixels + binMapWords;
  const microChunkTableWords =
    microChunkCount > 0 ? microChunkCount * 4 + microChunkCount * bins * 8 : 0;
  const scatterIndirectOffset = microChunkTableOffset + microChunkTableWords;
  const activeTilesOffset = scatterIndirectOffset + 4;
  const queueWords = activeTilesOffset + tileCapacity;
  uint(queueWords, "Queue word count", true);
  const words = 4 + bins * 4 + 1;
  nativeExecutionDispatch(Math.ceil(pixels / NATIVE_EXECUTION_WORKGROUP_SIZE), maxGroups);
  const maximum = Math.min(Number(limits.maxBufferSize), Number(limits.maxStorageBufferBindingSize));
  if (queueWords * 4 > maximum || words * 4 > maximum || bins * 8 > maximum) {
    throw new RangeError("Complete native execution working set exceeds negotiated buffer limits");
  }
  return Object.freeze({
    mode: "compact",
    pixels,
    ...partition,
    queueBytes: queueWords * 4,
    scratchBytes: words * 4,
    tileCapacity,
    maxGroups,
    tiles,
    dispatches: 3,
    microChunkCapacity,
    microChunkCount,
    microChunkTableOffset,
    scatterIndirectOffset,
    activeTilesOffset,
  });
}

export interface NativeMicroDispatchArgs {
  readonly buffer: GPUBuffer;
  readonly tilesOffset: number;
  readonly denseOffset: number;
}

export interface NativeExecutionBinsBindings {
  /** Owned by this input snapshot; retire only after its encoder fence. */
  readonly settings: GPUBuffer;
  readonly group: GPUBindGroup;
}

/** GPU-only tile work publication. Each bin has capacity for every tile; no
 * current-frame readback or lossy budget. One classifier plus finalization,
 * without prefix scan, pixel queue or scatter. Logical queue capacity is
 * 12 * tiles * bins + 32 * bins bytes, versus the retired 4 * pixels queue.
 * This trades bounded bank capacity for removing a full-screen gather/write.
 * Reference: WickedEngine df44c3db4c4927492bc9c791eac715d98d7ed091, MIT,
 * visibility_resolveCS.hlsl::main (per-bin tile banks). Local portable hash
 * and exact pixel masks replace its Wave/bindless assumptions.
 */
export class NativeExecutionBins {
  static async preparePipelines(graphics: GraphicsContext, finalPixel: boolean): Promise<void> {
    const { classifyDescriptor, finalizeDescriptor, scatterDescriptor } = executionLayouts(
      graphics.device,
      finalPixel,
    );
    await Promise.all([
      graphics.compute_pipelines.prepare({
        layout: { bindGroupLayouts: [classifyDescriptor] },
        compute: { module: { code: nativeExecutionClassifyWgsl(finalPixel) }, entryPoint: "classify" },
      }),
      graphics.compute_pipelines.prepare({
        layout: { bindGroupLayouts: [finalizeDescriptor] },
        compute: { module: { code: NATIVE_EXECUTION_FINALIZE_WGSL }, entryPoint: "finalize" },
      }),
      graphics.compute_pipelines.prepare({
        layout: { bindGroupLayouts: [scatterDescriptor] },
        compute: { module: { code: NATIVE_EXECUTION_SCATTER_WGSL }, entryPoint: "scatter" },
      }),
    ]);
  }

  private readonly bindGroups = new GpuBindGroupCache();
  readonly plan: NativeExecutionBinsPlan;
  readonly bins: readonly NativeExecutionBin[];
  readonly queue: GPUBuffer | null = null;
  /** words 0/1: malformed winner / pixel compaction invariant failure; must be zero. */
  readonly scratch: GPUBuffer | null = null;
  private readonly baseAllocatedBytes: number;
  readonly ready: Promise<void>;
  private readonly resources: GPUBuffer[] = [];
  private readonly accountingHandles = new Map<GPUBuffer, ResourceHandle>();
  private readonly accounting?: ResourceAccounting;
  private readonly bindings = new Set<NativeExecutionBinsBindings>();
  private readonly bindingSettings = new Map<GPUBuffer, number>();
  private classifyLayout: GPUBindGroupLayout | null = null;
  private countPipeline: GPUComputePipeline | null = null;
  private finalizePipeline: GPUComputePipeline | null = null;
  private finalizeGroup: GPUBindGroup | null = null;
  private scatterPipeline: GPUComputePipeline | null = null;
  private scatterGroup: GPUBindGroup | null = null;
  private scatterIndirectBuf: GPUBuffer | null = null;
  private knownBins: GPUBuffer | null = null;
  private state: "preparing" | "ready" | "retiring" | "destroyed" = "preparing";
  private readonly width: number;
  private readonly height: number;
  private readonly generationWord = new Uint32Array(1);
  private readonly finalPixel: boolean;

  constructor(
    private readonly device: GPUDevice,
    options: NativeExecutionBinsOptions,
  ) {
    this.plan = planNativeExecutionBins(device.limits, options);
    this.finalPixel = options.finalPixel ?? false;
    this.accounting = options.accounting ?? options.graphics?.resource_accounting;
    this.width = options.width;
    this.height = options.height;
    this.bins = Object.freeze(options.bins.map((bin) => Object.freeze({ ...bin })));
    void device.lost.then(() => this.destroy());
    if (this.plan.mode !== "compact") {
      this.baseAllocatedBytes = 0;
      this.state = "ready";
      this.ready = Promise.resolve();
      return;
    }
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    try {
      this.queue = this.buffer("queue", this.plan.queueBytes, storage | GPUBufferUsage.INDIRECT);
      this.scratch = this.buffer("scratch", this.plan.scratchBytes, storage);
      this.scatterIndirectBuf = this.buffer(
        "scatter indirect",
        16,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.UNIFORM
      );
      const known = new Uint32Array(this.bins.length * 2);
      this.bins.forEach((bin, index) => known.set([bin.programIndex, bin.bindingSet], index * 2));
      this.knownBins = this.buffer("known bins", known.byteLength, GPUBufferUsage.STORAGE, known);
      const { classifyDescriptor, finalizeDescriptor, scatterDescriptor } = executionLayouts(
        device,
        this.finalPixel,
      );
      this.classifyLayout = device.createBindGroupLayout(classifyDescriptor);
      const finalizeLayout = device.createBindGroupLayout(finalizeDescriptor);
      const scatterLayout = device.createBindGroupLayout(scatterDescriptor);
      const metadataWords = this.bins.length * NATIVE_EXECUTION_BIN_WORDS;
      const binMapOffset = metadataWords + this.plan.pixels;
      const microMaskLo = this.bins.length > 64 ? 0xffffffff : (options.microBinMaskLo ?? 0) >>> 0;
      const microMaskHi = this.bins.length > 64 ? 0xffffffff : (options.microBinMaskHi ?? 0) >>> 0;
      const settings = this.buffer(
        "finalize settings",
        64,
        GPUBufferUsage.UNIFORM,
        new Uint32Array([
          this.bins.length,
          this.plan.pixels,
          metadataWords,
          this.plan.maxGroups,
          this.plan.tileCapacity,
          Math.ceil(this.width / 8),
          binMapOffset,
          this.plan.microChunkCapacity,
          this.plan.microChunkCount,
          this.plan.microChunkTableOffset,
          microMaskLo,
          microMaskHi,
          this.plan.scatterIndirectOffset,
          this.plan.activeTilesOffset,
          0,
          0,
        ]),
      );
      this.finalizeGroup = this.bindGroups.create(device, {
        layout: finalizeLayout,
        entries: [
          { binding: 0, resource: { buffer: settings } },
          { binding: 1, resource: { buffer: this.scratch } },
          { binding: 2, resource: { buffer: this.knownBins } },
          { binding: 3, resource: { buffer: this.queue } },
          { binding: 4, resource: { buffer: this.scatterIndirectBuf } },
        ],
      });
      this.scatterGroup = this.bindGroups.create(device, {
        layout: scatterLayout,
        entries: [
          { binding: 0, resource: { buffer: settings } },
          { binding: 1, resource: { buffer: this.scratch } },
          { binding: 2, resource: { buffer: this.queue } },
          { binding: 3, resource: { buffer: this.scatterIndirectBuf } },
        ],
      });
      if (options.graphics !== undefined) {
        const pipeline = (
          code: string,
          entryPoint: string,
          layout: GPUBindGroupLayoutDescriptor,
        ): GPUComputePipeline =>
          options.graphics!.compute_pipelines.requirePrepared({
            layout: { bindGroupLayouts: [layout] },
            compute: { module: { code }, entryPoint },
          });
        this.countPipeline = pipeline(
          nativeExecutionClassifyWgsl(this.finalPixel),
          "classify",
          classifyDescriptor,
        );
        this.finalizePipeline = pipeline(NATIVE_EXECUTION_FINALIZE_WGSL, "finalize", finalizeDescriptor);
        this.scatterPipeline = pipeline(NATIVE_EXECUTION_SCATTER_WGSL, "scatter", scatterDescriptor);
        this.state = "ready";
        this.ready = Promise.resolve();
      } else {
        const classify = device.createShaderModule({
          label: "NativeSurface/bins classify",
          code: nativeExecutionClassifyWgsl(this.finalPixel),
        });
        const finalize = device.createShaderModule({
          label: "NativeSurface/bins finalize",
          code: NATIVE_EXECUTION_FINALIZE_WGSL,
        });
        const scatter = device.createShaderModule({
          label: "NativeSurface/bins scatter",
          code: NATIVE_EXECUTION_SCATTER_WGSL,
        });
        const classifyPipelineLayout = device.createPipelineLayout({
          bindGroupLayouts: [this.classifyLayout],
        });
        const finalizePipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [finalizeLayout] });
        const scatterPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [scatterLayout] });
        const queue = PipelineCompilationQueue.forDevice(device);
        this.ready = Promise.all([
          queue.run(
            () =>
              device.createComputePipelineAsync({
                label: "NativeSurface/bins classify",
                layout: classifyPipelineLayout,
                compute: { module: classify, entryPoint: "classify" },
              }),
            { label: "NativeSurface/bins classify", caller: "NativeExecutionBins" }
          ),
          queue.run(
            () =>
              device.createComputePipelineAsync({
                label: "NativeSurface/bins finalize",
                layout: finalizePipelineLayout,
                compute: { module: finalize, entryPoint: "finalize" },
              }),
            { label: "NativeSurface/bins finalize", caller: "NativeExecutionBins" }
          ),
          queue.run(
            () =>
              device.createComputePipelineAsync({
                label: "NativeSurface/bins scatter",
                layout: scatterPipelineLayout,
                compute: { module: scatter, entryPoint: "scatter" },
              }),
            { label: "NativeSurface/bins scatter", caller: "NativeExecutionBins" }
          ),
        ])
          .then(([classify, finalize, scatter]) => {
            if (this.state !== "preparing") {
              throw new Error("Native execution bins were cancelled before readiness");
            }
            this.countPipeline = classify;
            this.finalizePipeline = finalize;
            this.scatterPipeline = scatter;
            this.state = "ready";
          })
          .catch((error: unknown) => {
            this.destroy();
            throw error;
          });
        void this.ready.catch(() => undefined);
      }
      this.baseAllocatedBytes = this.resources.reduce((bytes, buffer) => bytes + buffer.size, 0);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  private buffer(label: string, size: number, usage: GPUBufferUsageFlags, data?: Uint32Array): GPUBuffer {
    const buffer = this.device.createBuffer({
      label: `NativeSurface/bins ${label}`,
      size,
      usage,
      mappedAtCreation: data !== undefined,
    });
    this.resources.push(buffer);
    this.track(buffer);
    if (data !== undefined) {
      new Uint32Array(buffer.getMappedRange()).set(data);
      buffer.unmap();
    }
    return buffer;
  }

  private track(buffer: GPUBuffer): void {
    const handle = this.accounting?.created(
      {
        kind: "buffer",
        category: "transient",
        owner: "NativeExecutionBins",
        bytes: buffer.size,
        label: buffer.label,
      },
      buffer,
    );
    if (handle) {
      this.accountingHandles.set(buffer, handle);
    }
  }

  private releaseBuffer(buffer: GPUBuffer): void {
    buffer.destroy();
    const handle = this.accountingHandles.get(buffer);
    if (handle) {
      this.accounting?.destroyed(handle);
      this.accountingHandles.delete(buffer);
    }
  }

  get allocatedBytes(): number {
    return this.state === "destroyed" ? 0 : this.baseAllocatedBytes + this.bindingSettings.size * 48;
  }

  /** Create once per stable input identity and reuse on replay. */
  createBindings(inputs: NativeExecutionBinsInputs, reusedSettings?: GPUBuffer): NativeExecutionBinsBindings {
    if (this.state !== "ready" || this.plan.mode !== "compact") {
      throw new Error("Only ready compact native bins have classification bindings");
    }
    this.validateGeneration(inputs.generation);
    if (reusedSettings !== undefined && !this.bindingSettings.has(reusedSettings)) {
      throw new Error("Native bins cannot reuse settings from a released or different owner");
    }
    const settings =
      reusedSettings ??
      this.device.createBuffer({
        label: "NativeSurface/bins frame settings",
        size: 48,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        mappedAtCreation: true,
      });
    const instanceGeneration = worldHotInstanceGeneration(inputs.frameInstances);
    if (reusedSettings === undefined) {
      const metadataWords = this.bins.length * NATIVE_EXECUTION_BIN_WORDS;
      new Uint32Array(settings.getMappedRange()).set([
        this.width,
        this.height,
        this.bins.length,
        this.plan.tileCapacity,
        inputs.generation,
        Math.ceil(this.width / 8),
        metadataWords,
        metadataWords + this.plan.pixels,
        this.plan.pixels,
        this.plan.maxGroups,
        this.plan.activeTilesOffset,
        instanceGeneration,
      ]);
      settings.unmap();
      this.track(settings);
    } else {
      this.generationWord[0] = instanceGeneration;
      this.device.queue.writeBuffer(settings, 44, this.generationWord);
    }
    try {
      const group = this.bindGroups.create(this.device, {
        layout: this.classifyLayout!,
        entries: [
          { binding: 0, resource: { buffer: settings } },
          { binding: 1, resource: inputs.visibility },
          { binding: 2, resource: { buffer: inputs.meshletWork } },
          { binding: 3, resource: { buffer: inputs.frameInstances } },
          { binding: 4, resource: { buffer: inputs.materialDirectory } },
          { binding: 5, resource: { buffer: this.knownBins! } },
          { binding: 6, resource: { buffer: this.scratch! } },
          { binding: 7, resource: { buffer: this.queue! } },
        ],
      });
      const bindings = Object.freeze({ settings, group });
      this.bindings.add(bindings);
      this.bindingSettings.set(settings, (this.bindingSettings.get(settings) ?? 0) + 1);
      return bindings;
    } catch (error) {
      if (reusedSettings === undefined) {
        this.releaseBuffer(settings);
      }
      throw error;
    }
  }

  private validateGeneration(generation: number): void {
    if (!Number.isSafeInteger(generation) || generation < 1 || generation > 0xffffffff) {
      throw new RangeError("Visibility generation must be a nonzero u32");
    }
  }

  /**
   * Update before encoding the next frame, after prior commands were submitted
   * or aborted. Queue ordering preserves prior submitted reads. This is a small
   * CPU-authored frame context upload, never a GPU readback/control round trip.
   */
  updateGeneration(bindings: NativeExecutionBinsBindings, generation: number): void {
    if (this.state !== "ready" || !this.bindings.has(bindings)) {
      throw new Error("Native execution generation update requires a live owner input snapshot");
    }
    this.validateGeneration(generation);
    this.generationWord[0] = generation;
    this.device.queue.writeBuffer(bindings.settings, 16, this.generationWord);
  }

  /** Caller must ensure the last encoding that used this snapshot has retired. */
  releaseBindings(bindings: NativeExecutionBinsBindings): void {
    if (this.bindings.delete(bindings)) {
      const references = this.bindingSettings.get(bindings.settings)! - 1;
      if (references === 0) {
        this.bindingSettings.delete(bindings.settings);
        this.releaseBuffer(bindings.settings);
      } else {
        this.bindingSettings.set(bindings.settings, references);
      }
    }
  }

  encode(
    encoder: GPUCommandEncoder,
    bindings?: NativeExecutionBinsBindings,
    microDispatch?: NativeMicroDispatchArgs,
  ): void {
    if (this.state !== "ready") {
      throw new Error("Native execution bins are not ready");
    }
    if (this.plan.mode !== "compact") {
      return;
    }
    if (bindings === undefined || !this.bindings.has(bindings)) {
      throw new Error("Native execution bins require a live matching input snapshot");
    }
    encoder.clearBuffer(this.scratch!);
    const classifyPass = beginNativeComputePass(encoder, 186, { label: "NativeSurface/bins classify" });
    classifyPass.setPipeline(this.countPipeline!);
    classifyPass.setBindGroup(0, bindings.group);
    if (microDispatch !== undefined) {
      classifyPass.dispatchWorkgroupsIndirect(microDispatch.buffer, microDispatch.tilesOffset);
    } else {
      classifyPass.dispatchWorkgroups(this.plan.tiles[0], this.plan.tiles[1]);
    }
    classifyPass.end();
    const compactPass = beginNativeComputePass(encoder, 186, { label: "NativeSurface/bins finalize and scatter" });
    compactPass.setPipeline(this.finalizePipeline!);
    compactPass.setBindGroup(0, this.finalizeGroup!);
    compactPass.dispatchWorkgroups(1, 1);
    compactPass.setPipeline(this.scatterPipeline!);
    compactPass.setBindGroup(0, this.scatterGroup!);
    compactPass.dispatchWorkgroupsIndirect(this.scatterIndirectBuf!, 0);
    compactPass.end();
  }

  indirectOffset(bin: number, window = 0): number {
    uint(bin, "Execution bin");
    if (
      bin >= this.bins.length ||
      !Number.isSafeInteger(window) ||
      window < 0 ||
      window >= this.plan.windows ||
      this.plan.mode !== "compact"
    ) {
      throw new RangeError("Native execution bin has no indirect queue record");
    }
    return (window * this.bins.length + bin) * NATIVE_EXECUTION_BIN_STRIDE + 8;
  }

  microChunkIndirectOffset(chunk: number): number {
    if (
      this.plan.mode !== "compact" ||
      this.plan.microChunkCount <= 0 ||
      !Number.isSafeInteger(chunk) ||
      chunk < 0 ||
      chunk >= this.plan.microChunkCount
    ) {
      throw new RangeError("Native execution chunk has no indirect record");
    }
    return (this.plan.microChunkTableOffset + chunk * 4) * 4;
  }

  microBinChunkIndirectOffset(chunk: number, bin: number): number {
    uint(bin, "Execution bin");
    if (
      this.plan.mode !== "compact" ||
      this.plan.microChunkCount <= 0 ||
      bin >= this.bins.length ||
      !Number.isSafeInteger(chunk) ||
      chunk < 0 ||
      chunk >= this.plan.microChunkCount
    ) {
      throw new RangeError("Native execution (chunk, bin) has no indirect record");
    }
    return (
      this.plan.microChunkTableOffset +
      this.plan.microChunkCount * 4 +
      (chunk * this.bins.length + bin) * 8
    ) * 4;
  }

  /** No implicit fence or submit. Owner must await its actual last-use fence. */
  markStorageRetired(): void {
    this.accountingHandles.forEach((handle) => this.accounting?.setRetired(handle, true));
  }

  async retire(fence: Promise<unknown>): Promise<void> {
    this.state = "retiring";
    this.markStorageRetired();
    try {
      await fence;
    } finally {
      this.destroy();
    }
  }

  destroy(): void {
    this.bindGroups.clear();
    if (this.state === "destroyed") {
      return;
    }
    this.state = "destroyed";
    for (const settings of this.bindingSettings.keys()) {
      this.releaseBuffer(settings);
    }
    this.bindingSettings.clear();
    this.bindings.clear();
    for (const buffer of this.resources) {
      this.releaseBuffer(buffer);
    }
  }
}
