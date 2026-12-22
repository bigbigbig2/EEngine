import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES } from "../../shaders/gi/gi_scene_query.js";
import {
  GLASS_ALPHA_ARGS_BYTES,
  GLASS_ALPHA_ARGS_RESET,
  GLASS_ALPHA_DEFERRED_SLICE_MODE,
  GLASS_ALPHA_INITIAL_RANGE_MODE,
  GLASS_ALPHA_JOB_BYTES,
  GLASS_ALPHA_NONEMPTY_ARGS_OFFSET,
  glassAlphaResolveAttributesWgsl,
  GLASS_ALPHA_QUEUE_MATERIAL_ARGS_OFFSET,
  GLASS_ALPHA_SLICE_WGSL
} from "../../shaders/lighting/glass_alpha_resume.js";
import { GLASS_TRACE_TILE_EDGE } from "../../shaders/lighting/glass_trace_record.js";
import { solidGlassTraceWgsl } from "../../shaders/lighting/solid_glass_refraction.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import type { GiSceneMaterials } from "../gi/GiSceneMaterials.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";

const TILE_PIXELS = GLASS_TRACE_TILE_EDGE ** 2;
const BATCH_CONTROL_BYTES = 16;
const SLOT_BYTES = 2 * GLASS_ALPHA_JOB_BYTES + GI_SCENE_HIT_BYTES + GI_SCENE_MATERIAL_BYTES;
type Pipelines = readonly [trace: GPUComputePipeline, slice: GPUComputePipeline];
export type GlassAlphaWaveArgs = { readonly buffer: GPUBuffer; readonly offset: number };
export interface GlassAlphaFrameResult {
  readonly finalArgs: GlassAlphaWaveArgs;
  readonly deferredStatus: GlassAlphaWaveArgs | null;
  readonly encodedSlices: number;
  readonly deferredSlices: number;
  readonly wavesPerSlice: number;
}
const pipelinesByDevice = new WeakMap<GPUDevice, Promise<Pipelines>>();
const attributesByDevice = new WeakMap<GPUDevice, Map<number, Promise<GPUComputePipeline>>>();

/** A slice is admitted at one checkpoint per input pixel. Successive waves
 * reuse the same capacity because each job emits at most one successor.
 * Full-frame mode traces all active tiles in pass 0 and spills any overflowed
 * tiles into bounded deferred slices without overwriting settled pixels. */
export class SolidGlassAlphaContinuation extends GiGpuOwner {
  private readonly jobs: GPUBuffer;
  private readonly hits: GPUBuffer;
  private readonly coverage: GPUBuffer;
  private readonly indirect: readonly [GPUBuffer, GPUBuffer];
  private readonly waveStride: number;
  private readonly bankBytes: number;
  private readonly deferredWordBase: number;
  private readonly deferredHeaderAndBitmapBytes: number;
  readonly maxDeferredTiles: number;
  private readonly sliceArgs: GPUBuffer;
  private readonly reset: GPUBuffer;
  private readonly deferredConfig: GPUBuffer;
  private readonly initialFullSettings: GPUBuffer;
  private readonly settings: readonly [GPUBuffer, GPUBuffer];
  private readonly extractSettings: readonly [GPUBuffer, GPUBuffer];

  private constructor(device: GPUDevice, private readonly pipelines: Pipelines, readonly tileCapacity: number,
    readonly waveCapacity: number, waveStride: number, maximumBytes: number,
    private readonly attributes: GPUComputePipeline, readonly bankCount: number, maxDeferredTiles: number,
    accounting?: ResourceAccounting) {
    const capacity = tileCapacity * TILE_PIXELS;
    super(device, "SolidGlass/alpha continuation", maximumBytes, accounting);
    this.waveStride = waveStride;
    this.maxDeferredTiles = maxDeferredTiles;
    const bankBytes = Math.ceil((waveCapacity + 1) / 2) * waveStride;
    this.bankBytes = bankBytes;
    const deferredBitmapWords = maxDeferredTiles > 0 ? Math.ceil(maxDeferredTiles / 32) : 0;
    const deferredTailBytes = maxDeferredTiles > 0 ? (4 + deferredBitmapWords + maxDeferredTiles) * 4 : 0;
    this.deferredWordBase = maxDeferredTiles > 0 ? bankBytes / 4 : 0;
    this.deferredHeaderAndBitmapBytes = maxDeferredTiles > 0 ? (4 + deferredBitmapWords) * 4 : 0;
    try {
      this.jobs = this.allocate("checkpoint waves", capacity * 2 * GLASS_ALPHA_JOB_BYTES, GPUBufferUsage.STORAGE);
      this.hits = this.allocate("candidate hits", capacity * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE);
      this.coverage = this.allocate("coverage", capacity * GI_SCENE_MATERIAL_BYTES, GPUBufferUsage.STORAGE);
      const argsUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.UNIFORM |
        GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
      this.indirect = [
        this.allocate("work A", bankBytes + deferredTailBytes, argsUsage),
        this.allocate("work B", bankBytes, argsUsage),
      ];
      this.sliceArgs = this.allocate("slice args", BATCH_CONTROL_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT);
      this.reset = this.allocate("empty wave argument slots", bankBytes,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
      const resetWords = new Uint32Array(bankBytes / 4);
      for (let offset = 0; offset < resetWords.length; offset += waveStride / 4) {
        resetWords.set(GLASS_ALPHA_ARGS_RESET, offset);
      }
      device.queue.writeBuffer(this.reset, 0, resetWords);
      const control = (label: string, values: Uint32Array<ArrayBuffer>) => {
        const buffer = this.allocate(label, BATCH_CONTROL_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(buffer, 0, values);
        return buffer;
      };
      this.deferredConfig = control(
        "deferred spill config",
        new Uint32Array([this.deferredWordBase, deferredBitmapWords, maxDeferredTiles, 0])
      );
      this.initialFullSettings = control(
        "initial full frame",
        new Uint32Array([GLASS_ALPHA_INITIAL_RANGE_MODE, 0, capacity, 0])
      );
      this.settings = [
        control("resume A", new Uint32Array([0, capacity, capacity, 0])),
        control("resume B", new Uint32Array([capacity, 0, capacity, 0])),
      ];
      this.extractSettings = [
        control("extract A", new Uint32Array([0, capacity, 0, 0])),
        control("extract B", new Uint32Array([capacity, capacity, 0, 0])),
      ];
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static estimateBytes(device: GPUDevice, tileCapacity: number, waveCapacity: number, maxDeferredTiles = 0): number {
    const slots = tileCapacity * TILE_PIXELS;
    const alignment = Math.max(device.limits.minUniformBufferOffsetAlignment, device.limits.minStorageBufferOffsetAlignment);
    const stride = Math.ceil(GLASS_ALPHA_ARGS_BYTES / alignment) * alignment;
    const bankBytes = Math.ceil((waveCapacity + 1) / 2) * stride;
    const deferredBitmapWords = maxDeferredTiles > 0 ? Math.ceil(maxDeferredTiles / 32) : 0;
    const deferredTailBytes = maxDeferredTiles > 0 ? (4 + deferredBitmapWords + maxDeferredTiles) * 4 : 0;
    return slots * SLOT_BYTES + 3 * bankBytes + deferredTailBytes + 7 * BATCH_CONTROL_BYTES;
  }

  static async create(device: GPUDevice, tileCapacity: number, waveCapacity: number, maximumBytes: number,
    bankCount: number, accounting?: ResourceAccounting, maxDeferredTiles = 0) {
    const slots = tileCapacity * TILE_PIXELS;
    const alignment = Math.max(device.limits.minUniformBufferOffsetAlignment, device.limits.minStorageBufferOffsetAlignment);
    const stride = Math.ceil(GLASS_ALPHA_ARGS_BYTES / alignment) * alignment;
    const bankBytes = Math.ceil((waveCapacity + 1) / 2) * stride;
    const deferredBitmapWords = maxDeferredTiles > 0 ? Math.ceil(maxDeferredTiles / 32) : 0;
    const deferredTailBytes = maxDeferredTiles > 0 ? (4 + deferredBitmapWords + maxDeferredTiles) * 4 : 0;
    const bytes = slots * SLOT_BYTES + 3 * bankBytes + deferredTailBytes + 7 * BATCH_CONTROL_BYTES;
    if (!Number.isSafeInteger(tileCapacity) || tileCapacity <= 0 || !Number.isSafeInteger(bytes) || bytes > maximumBytes ||
        !Number.isSafeInteger(waveCapacity) || waveCapacity < 0 ||
        !Number.isSafeInteger(maxDeferredTiles) || maxDeferredTiles < 0 || maxDeferredTiles > 65536 ||
        bankBytes + deferredTailBytes > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) ||
        !Number.isSafeInteger(bankCount) || bankCount < 1 || bankCount > 4 ||
        tileCapacity * 2 > device.limits.maxComputeWorkgroupsPerDimension ||
        slots * 2 * GLASS_ALPHA_JOB_BYTES > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) ||
        device.limits.maxStorageBuffersPerShaderStage < 8) {
      throw new RangeError("Glass continuation exceeds the admitted slice or device limits");
    }
    const compile = (label: string, code: string, entryPoint: string) =>
      PipelineCompilationQueue.forDevice(device).run(() => device.createComputePipelineAsync({
        label, layout: "auto", compute: { module: device.createShaderModule({ label, code }), entryPoint },
      }), label);
    let pending = pipelinesByDevice.get(device);
    if (pending === undefined) {
      pending = Promise.all([
        compile("SolidGlass/trace with alpha continuation", solidGlassTraceWgsl(true), "main"),
        compile("SolidGlass/admit tile slice", GLASS_ALPHA_SLICE_WGSL, "glass_alpha_slice"),
      ]);
      pipelinesByDevice.set(device, pending);
      void pending.catch(() => pipelinesByDevice.delete(device));
    }
    let attributeCache = attributesByDevice.get(device);
    if (attributeCache === undefined) {
      attributeCache = new Map();
      attributesByDevice.set(device, attributeCache);
    }
    let attr = attributeCache.get(bankCount);
    if (attr === undefined) {
      attr = compile("SolidGlass/resolve paused alpha attributes", glassAlphaResolveAttributesWgsl(bankCount),
        "gi_cwbvh8_resolve_attributes");
      attributeCache.set(bankCount, attr);
      const cache = attributeCache;
      void attr.catch(() => cache.delete(bankCount));
    }
    const [pipelines, attributes] = await Promise.all([pending, attr]);
    return new SolidGlassAlphaContinuation(device, pipelines, tileCapacity, waveCapacity, stride, bytes, attributes,
      bankCount, maxDeferredTiles, accounting);
  }

  private encodeWaveLoop(
    command: GPUCommandContext,
    pass: GPUComputePassEncoder,
    core: GPUBindGroup,
    materials: GiSceneMaterials,
    geometry: NonNullable<GiSceneQuery["geometryAttributeResources"]>,
    globals: readonly GPUBindGroupEntry[],
    waves: number,
    feedback?: GPUBuffer
  ): GlassAlphaWaveArgs {
    const [trace] = this.pipelines;
    const count = this.tileCapacity * TILE_PIXELS;
    const traceGroup = (settings: GPUBuffer, previous: GlassAlphaWaveArgs, next: GlassAlphaWaveArgs) =>
      this.device.createBindGroup({
        layout: trace.getBindGroupLayout(0),
        entries: [
          ...globals,
          { binding: 7, resource: { buffer: this.jobs } },
          { binding: 8, resource: { ...next, size: GLASS_ALPHA_ARGS_BYTES } },
          { binding: 9, resource: { buffer: this.coverage } },
          { binding: 10, resource: { buffer: settings } },
          { binding: 11, resource: { ...previous, size: 16 } },
        ],
      });
    const resolve = (args: GlassAlphaWaveArgs, index: number) =>
      this.device.createBindGroup({
        layout: this.attributes.getBindGroupLayout(0),
        entries: [
          ...geometry.banks.map((buffer, binding) => ({ binding, resource: { buffer } })),
          { binding: 4, resource: { buffer: geometry.directories } },
          { binding: 5, resource: { buffer: geometry.transforms } },
          { binding: 6, resource: { buffer: this.jobs } },
          { binding: 7, resource: { buffer: this.hits } },
          { binding: 8, resource: { buffer: this.extractSettings[index]! } },
          { binding: 9, resource: { ...args, size: 16 } },
        ],
      });
    let args: GlassAlphaWaveArgs = { buffer: this.indirect[0], offset: 0 };
    let readSlot = 0 as 0 | 1;
    for (let wave = 0; wave < waves; wave++) {
      pass.setPipeline(this.attributes);
      pass.setBindGroup(0, resolve(args, readSlot));
      pass.dispatchWorkgroupsIndirect(args.buffer, args.offset);
      materials.encode(command, this.hits, this.coverage, true, feedback, count,
        undefined, args.buffer, args.offset + GLASS_ALPHA_QUEUE_MATERIAL_ARGS_OFFSET, 324, "Glass alpha", pass, 0, 0,
        args.buffer, args.offset + GLASS_ALPHA_NONEMPTY_ARGS_OFFSET);
      const next = (1 - readSlot) as 0 | 1;
      const nextArgs: GlassAlphaWaveArgs = {
        buffer: this.indirect[next],
        offset: Math.floor((wave + 1) / 2) * this.waveStride
      };
      pass.setPipeline(trace);
      pass.setBindGroup(0, traceGroup(this.settings[readSlot], args, nextArgs));
      pass.setBindGroup(1, core);
      pass.dispatchWorkgroupsIndirect(args.buffer, args.offset);
      args = nextArgs;
      readSlot = next;
    }
    return args;
  }

  /** Runs the admitted slice of the frame's active tile list.
   * The returned args retain remaining jobs after the final encoded wave. */
  encodeSlice(command: GPUCommandContext, query: GiSceneQuery, materials: GiSceneMaterials,
    globals: readonly GPUBindGroupEntry[], initialArgs: GPUBuffer, tileBase: number, waves: number,
    shadow: Parameters<GiSceneQuery["encodeInlineCore8ShadowGroup"]>[2], feedback?: GPUBuffer): GlassAlphaWaveArgs | null {
    const count = this.tileCapacity * TILE_PIXELS;
    if (!Number.isSafeInteger(waves) || waves < 0 || waves > this.waveCapacity || count > materials.capacity ||
        !Number.isSafeInteger(tileBase) || tileBase < 0 || tileBase + this.tileCapacity > 65536) {
      throw new RangeError("Glass continuation slice exceeds its input or material range");
    }
    const [trace, slice] = this.pipelines;
    const geometry = query.geometryAttributeResources;
    if (geometry === null || geometry.bankCount !== this.bankCount) return null;
    const core = query.encodeInlineCore8ShadowGroup(command, trace.getBindGroupLayout(1), shadow);
    if (core === null) return null;
    this.observe(command);
    const initialSettings = command.allocateTransientBufferAndLoad(
      new Uint32Array([GLASS_ALPHA_INITIAL_RANGE_MODE, 0, count, tileBase]).buffer, GPUBufferUsage.UNIFORM);
    const sliceGroup = this.device.createBindGroup({
      layout: slice.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: initialArgs } },
        { binding: 1, resource: { buffer: this.sliceArgs } },
        { binding: 2, resource: { buffer: initialSettings } },
      ],
    });
    const firstTraceGroup = this.device.createBindGroup({
      layout: trace.getBindGroupLayout(0),
      entries: [
        ...globals,
        { binding: 7, resource: { buffer: this.jobs } },
        { binding: 8, resource: { buffer: this.indirect[0], offset: 0, size: GLASS_ALPHA_ARGS_BYTES } },
        { binding: 9, resource: { buffer: this.coverage } },
        { binding: 10, resource: { buffer: initialSettings } },
        { binding: 11, resource: { buffer: this.reset, offset: 0, size: 16 } },
      ],
    });
    // A wave writes a fresh slot in the opposite bank from its indirect and
    // uniform reads. Initializing each bank up front eliminates per-wave resets.
    const lastOffset = Math.floor(waves / 2) * this.waveStride;
    const bankUsage = lastOffset + GLASS_ALPHA_ARGS_BYTES;
    command.copyBufferToBuffer(this.reset, 0, this.indirect[0], 0, bankUsage);
    if (waves > 0) {
      const alternateUsage = Math.floor((waves - 1) / 2) * this.waveStride + GLASS_ALPHA_ARGS_BYTES;
      command.copyBufferToBuffer(this.reset, 0, this.indirect[1], 0, alternateUsage);
    }
    materials.resetGatedDispatchArgs(command);
    const pass = command.gpu_encoder.beginComputePass({ label: "Glass alpha continuation slice" });
    pass.setPipeline(slice);
    pass.setBindGroup(0, sliceGroup);
    pass.dispatchWorkgroups(1);
    pass.setPipeline(trace);
    pass.setBindGroup(0, firstTraceGroup);
    pass.setBindGroup(1, core);
    pass.dispatchWorkgroupsIndirect(this.sliceArgs, 0);
    const args = this.encodeWaveLoop(command, pass, core, materials, geometry, globals, waves, feedback);
    pass.end();
    return args;
  }

  /**
   * Production main-frame scheduler: traces ALL active glass tiles in pass 0 so frames with
   * <= capacity Unknown-alpha pixels resolve in a single pass with zero slice fragmentation.
   * When totalTiles > tileCapacity and deferred spill is enabled, overflowed pixels stamp
   * GLASS_DEFERRED and spill their unique tiles into bounded deferred slices that skip settled pixels.
   */
  encodeFrame(
    command: GPUCommandContext,
    query: GiSceneQuery,
    materials: GiSceneMaterials,
    globals: readonly GPUBindGroupEntry[],
    initialArgs: GPUBuffer,
    totalTiles: number,
    waves: number,
    shadow: Parameters<GiSceneQuery["encodeInlineCore8ShadowGroup"]>[2],
    feedback?: GPUBuffer,
    maxDeferredSlices?: number,
    beginPass?: (label: string) => GPUComputePassEncoder
  ): GlassAlphaFrameResult | null {
    const count = this.tileCapacity * TILE_PIXELS;
    if (!Number.isSafeInteger(waves) || waves < 0 || waves > this.waveCapacity || count > materials.capacity ||
        !Number.isSafeInteger(totalTiles) || totalTiles < 0 || totalTiles > 65536) {
      throw new RangeError("Glass continuation frame exceeds its input or material range");
    }
    const [trace, slice] = this.pipelines;
    const geometry = query.geometryAttributeResources;
    if (geometry === null || geometry.bankCount !== this.bankCount) return null;
    const core = query.encodeInlineCore8ShadowGroup(command, trace.getBindGroupLayout(1), shadow);
    if (core === null) return null;
    this.observe(command);

    const lastOffset = Math.floor(waves / 2) * this.waveStride;
    const bankUsage = lastOffset + GLASS_ALPHA_ARGS_BYTES;
    const alternateUsage = waves > 0 ? Math.floor((waves - 1) / 2) * this.waveStride + GLASS_ALPHA_ARGS_BYTES : 0;
    const canSpill = this.maxDeferredTiles > 0 && totalTiles > this.tileCapacity;
    const requiredDeferredSlices = canSpill ? Math.ceil((totalTiles - this.tileCapacity) / this.tileCapacity) : 0;
    const deferredSlices = canSpill
      ? Math.max(0, Math.min(requiredDeferredSlices, maxDeferredSlices ?? requiredDeferredSlices))
      : 0;
    const deferredStatus: GlassAlphaWaveArgs | null = canSpill
      ? { buffer: this.indirect[0], offset: this.deferredWordBase * 4 }
      : null;

    command.copyBufferToBuffer(this.reset, 0, this.indirect[0], 0, bankUsage);
    if (canSpill) {
      command.clearBuffer(this.indirect[0], this.deferredWordBase * 4, this.deferredHeaderAndBitmapBytes);
    }
    if (alternateUsage > 0) {
      command.copyBufferToBuffer(this.reset, 0, this.indirect[1], 0, alternateUsage);
    }
    materials.resetGatedDispatchArgs(command);

    const pass0TraceGroup = this.device.createBindGroup({
      layout: trace.getBindGroupLayout(0),
      entries: [
        ...globals,
        { binding: 7, resource: { buffer: this.jobs } },
        {
          binding: 8,
          resource: canSpill
            ? { buffer: this.indirect[0] }
            : { buffer: this.indirect[0], offset: 0, size: GLASS_ALPHA_ARGS_BYTES }
        },
        { binding: 9, resource: { buffer: this.coverage } },
        { binding: 10, resource: { buffer: this.initialFullSettings } },
        { binding: 11, resource: { buffer: canSpill ? this.deferredConfig : this.reset, offset: 0, size: 16 } },
      ],
    });
    const openPass = beginPass ?? ((label: string) => command.gpu_encoder.beginComputePass({ label }));
    const pass0 = openPass("Transparency/SolidGlassRefract");
    pass0.setPipeline(trace);
    pass0.setBindGroup(0, pass0TraceGroup);
    pass0.setBindGroup(1, core);
    pass0.dispatchWorkgroupsIndirect(initialArgs, 0);
    let finalArgs = this.encodeWaveLoop(command, pass0, core, materials, geometry, globals, waves, feedback);
    pass0.end();

    for (let d = 0; d < deferredSlices; d++) {
      // Reset wave argument slots only; keep deferredCount + deferredBitmap + deferredTiles intact.
      command.copyBufferToBuffer(this.reset, 0, this.indirect[0], 0, bankUsage);
      if (alternateUsage > 0) {
        command.copyBufferToBuffer(this.reset, 0, this.indirect[1], 0, alternateUsage);
      }
      materials.resetGatedDispatchArgs(command);
      const deferredSettings = command.allocateTransientBufferAndLoad(
        new Uint32Array([GLASS_ALPHA_DEFERRED_SLICE_MODE, 0, count, d * this.tileCapacity]).buffer,
        GPUBufferUsage.UNIFORM
      );
      const deferredSliceGroup = this.device.createBindGroup({
        layout: slice.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.indirect[0], offset: this.deferredWordBase * 4, size: 16 } },
          { binding: 1, resource: { buffer: this.sliceArgs } },
          { binding: 2, resource: { buffer: deferredSettings } },
        ],
      });
      const deferredTraceGroup = this.device.createBindGroup({
        layout: trace.getBindGroupLayout(0),
        entries: [
          ...globals,
          { binding: 7, resource: { buffer: this.jobs } },
          { binding: 8, resource: { buffer: this.indirect[0] } },
          { binding: 9, resource: { buffer: this.coverage } },
          { binding: 10, resource: { buffer: deferredSettings } },
          { binding: 11, resource: { buffer: this.deferredConfig, offset: 0, size: 16 } },
        ],
      });
      const deferredPass = openPass("Transparency/SolidGlassRefract");
      deferredPass.setPipeline(slice);
      deferredPass.setBindGroup(0, deferredSliceGroup);
      deferredPass.dispatchWorkgroups(1);
      deferredPass.setPipeline(trace);
      deferredPass.setBindGroup(0, deferredTraceGroup);
      deferredPass.setBindGroup(1, core);
      deferredPass.dispatchWorkgroupsIndirect(this.sliceArgs, 0);
      finalArgs = this.encodeWaveLoop(command, deferredPass, core, materials, geometry, globals, waves, feedback);
      deferredPass.end();
    }

    return {
      finalArgs,
      deferredStatus,
      encodedSlices: 1 + deferredSlices,
      deferredSlices,
      wavesPerSlice: waves
    };
  }
}
