import { core8AttributeWindEntries } from "./Core8GeometryProfile.js";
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
  GLASS_ALPHA_SLICE_WGSL,
  glassAlphaSliceAndResetWgsl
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
const pipelinesByDevice = new WeakMap<GPUDevice, Map<string, Promise<Pipelines>>>();
const attributesByDevice = new WeakMap<GPUDevice, Map<number, Promise<GPUComputePipeline>>>();
const sliceResetByDevice = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();

interface CachedResolveSet {
  readonly bank0: GPUBuffer;
  readonly directories: GPUBuffer;
  readonly transforms: GPUBuffer;
  readonly groups: readonly GPUBindGroup[];
  readonly extra: readonly GPUBindingResource[];
}

interface CachedTraceSet {
  readonly globalsResources: readonly GPUBindingResource[];
  readonly waveGroups: readonly GPUBindGroup[];
  readonly pass0SpillGroup: GPUBindGroup;
  readonly pass0NoSpillGroup: GPUBindGroup;
  readonly deferredTraceGroups: Map<number, GPUBindGroup>;
}

interface DeferredSlotBuffers {
  readonly settings: GPUBuffer;
  readonly sliceResetSettings: GPUBuffer;
  readonly sliceResetGroup: GPUBindGroup;
}

function sameResources(a: readonly GPUBindingResource[], b: readonly GPUBindingResource[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x === y) continue;
    if (typeof x === "object" && typeof y === "object" && "buffer" in x && "buffer" in y) {
      if (x.buffer !== y.buffer || x.offset !== y.offset || x.size !== y.size) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** A slice is admitted at one checkpoint per input pixel. Successive waves
 * reuse the same capacity because each job emits at most one successor.
 * Full-frame mode traces all active tiles in pass 0 and spills any overflowed
 * tiles into single-pass fused deferred slices without overwriting settled pixels. */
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
  private readonly deferredSlots = new Map<number, DeferredSlotBuffers>();
  private readonly extraOwnedBuffers: GPUBuffer[] = [];
  private resolveCache: CachedResolveSet | null = null;
  private readonly traceCache: CachedTraceSet[] = [];

  private constructor(
    device: GPUDevice,
    private readonly pipelines: Pipelines,
    private readonly sliceResetPipeline: GPUComputePipeline,
    readonly tileCapacity: number,
    readonly waveCapacity: number,
    waveStride: number,
    maximumBytes: number,
    private readonly attributes: GPUComputePipeline,
    readonly bankCount: number,
    readonly withWpo: boolean,
    readonly partial: boolean,
    maxDeferredTiles: number,
    accounting?: ResourceAccounting
  ) {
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
      const argsUsage =
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.UNIFORM |
        GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
      this.indirect = [
        this.allocate("work A", bankBytes + deferredTailBytes, argsUsage),
        this.allocate("work B", bankBytes, argsUsage)
      ];
      this.sliceArgs = this.allocate("slice args", BATCH_CONTROL_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT);
      this.reset = this.allocate(
        "empty wave argument slots",
        bankBytes,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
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
        control("resume B", new Uint32Array([capacity, 0, capacity, 0]))
      ];
      this.extractSettings = [
        control("extract A", new Uint32Array([0, capacity, 0, 0])),
        control("extract B", new Uint32Array([capacity, capacity, 0, 0]))
      ];
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  override destroy(): void {
    for (const buf of this.extraOwnedBuffers) {
      buf.destroy();
    }
    this.extraOwnedBuffers.length = 0;
    this.deferredSlots.clear();
    this.resolveCache = null;
    this.traceCache.length = 0;
    super.destroy();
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

  static async create(
    device: GPUDevice,
    tileCapacity: number,
    waveCapacity: number,
    maximumBytes: number,
    bankCount: number,
    accounting?: ResourceAccounting,
    maxDeferredTiles = 0,
    withWpo = false,
    partial = false
  ) {
    const slots = tileCapacity * TILE_PIXELS;
    const alignment = Math.max(device.limits.minUniformBufferOffsetAlignment, device.limits.minStorageBufferOffsetAlignment);
    const stride = Math.ceil(GLASS_ALPHA_ARGS_BYTES / alignment) * alignment;
    const slotsPerBank = Math.ceil((waveCapacity + 1) / 2);
    const bankBytes = slotsPerBank * stride;
    const deferredBitmapWords = maxDeferredTiles > 0 ? Math.ceil(maxDeferredTiles / 32) : 0;
    const deferredTailBytes = maxDeferredTiles > 0 ? (4 + deferredBitmapWords + maxDeferredTiles) * 4 : 0;
    const bytes = slots * SLOT_BYTES + 3 * bankBytes + deferredTailBytes + 7 * BATCH_CONTROL_BYTES;
    if (
      !Number.isSafeInteger(tileCapacity) || tileCapacity <= 0 || !Number.isSafeInteger(bytes) || bytes > maximumBytes ||
      !Number.isSafeInteger(waveCapacity) || waveCapacity < 0 ||
      !Number.isSafeInteger(maxDeferredTiles) || maxDeferredTiles < 0 || maxDeferredTiles > 65536 ||
      bankBytes + deferredTailBytes > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) ||
      !Number.isSafeInteger(bankCount) || bankCount < 1 || bankCount > 4 ||
      tileCapacity * 2 > device.limits.maxComputeWorkgroupsPerDimension ||
      slots * 2 * GLASS_ALPHA_JOB_BYTES > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) ||
      device.limits.maxStorageBuffersPerShaderStage < Math.max(8, bankCount + 4 + Number(withWpo))
    ) {
      throw new RangeError("Glass continuation exceeds the admitted slice or device limits");
    }
    const compile = (label: string, code: string, entryPoint: string) =>
      PipelineCompilationQueue.forDevice(device).run(
        () =>
          device.createComputePipelineAsync({
            label,
            layout: "auto",
            compute: { module: device.createShaderModule({ label, code }), entryPoint }
          }),
        label
      );
    let pipelineCache = pipelinesByDevice.get(device);
    if (pipelineCache === undefined) {
      pipelineCache = new Map();
      pipelinesByDevice.set(device, pipelineCache);
    }
    const profileKey = `${withWpo}/${partial}`;
    const cacheForProfile = pipelineCache;
    let pending = pipelineCache.get(profileKey);
    if (pending === undefined) {
      pending = Promise.all([
        compile("SolidGlass/trace with alpha continuation", solidGlassTraceWgsl(true, withWpo, partial), "main"),
        compile("SolidGlass/admit tile slice", GLASS_ALPHA_SLICE_WGSL, "glass_alpha_slice")
      ]);
      pipelineCache.set(profileKey, pending);
      void pending.catch(() => cacheForProfile.delete(profileKey));
    }
    let attributeCache = attributesByDevice.get(device);
    if (attributeCache === undefined) {
      attributeCache = new Map();
      attributesByDevice.set(device, attributeCache);
    }
    const attrKey = bankCount * 2 + Number(withWpo);
    let attr = attributeCache.get(attrKey);
    if (attr === undefined) {
      attr = compile(
        "SolidGlass/resolve paused alpha attributes",
        glassAlphaResolveAttributesWgsl(bankCount, withWpo),
        "gi_cwbvh8_resolve_attributes"
      );
      attributeCache.set(attrKey, attr);
      const cache = attributeCache;
      void attr.catch(() => cache.delete(attrKey));
    }
    let sliceResetCache = sliceResetByDevice.get(device);
    if (sliceResetCache === undefined) {
      sliceResetCache = new Map();
      sliceResetByDevice.set(device, sliceResetCache);
    }
    const resetKey = `${slotsPerBank}/${stride / 4}`;
    let sliceReset = sliceResetCache.get(resetKey);
    if (sliceReset === undefined) {
      sliceReset = compile(
        "SolidGlass/admit deferred slice and reset",
        glassAlphaSliceAndResetWgsl(slotsPerBank, stride / 4),
        "glass_alpha_slice_and_reset"
      );
      sliceResetCache.set(resetKey, sliceReset);
      const cache = sliceResetCache;
      void sliceReset.catch(() => cache.delete(resetKey));
    }
    const [pipelines, attributes, sliceResetPipeline] = await Promise.all([pending, attr, sliceReset]);
    return new SolidGlassAlphaContinuation(
      device,
      pipelines,
      sliceResetPipeline,
      tileCapacity,
      waveCapacity,
      stride,
      bytes,
      attributes,
      bankCount,
      withWpo,
      partial,
      maxDeferredTiles,
      accounting
    );
  }

  private getDeferredSlot(sliceIndex: number): DeferredSlotBuffers {
    let slot = this.deferredSlots.get(sliceIndex);
    if (slot === undefined) {
      const capacity = this.tileCapacity * TILE_PIXELS;
      const tileBase = sliceIndex * this.tileCapacity;
      const settings = this.device.createBuffer({
        label: `SolidGlass/alpha deferred settings ${sliceIndex}`,
        size: BATCH_CONTROL_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.device.queue.writeBuffer(
        settings,
        0,
        new Uint32Array([GLASS_ALPHA_DEFERRED_SLICE_MODE, 0, capacity, tileBase])
      );
      const sliceResetSettings = this.device.createBuffer({
        label: `SolidGlass/alpha deferred reset cfg ${sliceIndex}`,
        size: BATCH_CONTROL_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.device.queue.writeBuffer(
        sliceResetSettings,
        0,
        new Uint32Array([this.deferredWordBase, 0, capacity, tileBase])
      );
      this.extraOwnedBuffers.push(settings, sliceResetSettings);
      const sliceResetGroup = this.device.createBindGroup({
        layout: this.sliceResetPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.indirect[0] } },
          { binding: 1, resource: { buffer: this.indirect[1] } },
          { binding: 2, resource: { buffer: this.sliceArgs } },
          { binding: 3, resource: { buffer: sliceResetSettings } }
        ]
      });
      slot = { settings, sliceResetSettings, sliceResetGroup };
      this.deferredSlots.set(sliceIndex, slot);
    }
    return slot;
  }

  private getCachedResolveGroups(geometry: NonNullable<GiSceneQuery["geometryAttributeResources"]>, extra: GPUBindGroupEntry[]): readonly GPUBindGroup[] {
    const bank0 = geometry.banks[0]!;
    if (
      this.resolveCache !== null &&
      this.resolveCache.bank0 === bank0 &&
      this.resolveCache.directories === geometry.directories &&
      this.resolveCache.transforms === geometry.transforms &&
      sameResources(this.resolveCache.extra, extra.map(e => e.resource))
    ) {
      return this.resolveCache.groups;
    }
    const groups: GPUBindGroup[] = [];
    for (let wave = 0; wave < this.waveCapacity; wave++) {
      const readSlot = (wave & 1) as 0 | 1;
      const argsOffset = (wave >>> 1) * this.waveStride;
      groups.push(
        this.device.createBindGroup({
          layout: this.attributes.getBindGroupLayout(0),
          entries: [
            ...geometry.banks.map((buffer, binding) => ({ binding, resource: { buffer } })),
            { binding: 4, resource: { buffer: geometry.directories } },
            { binding: 5, resource: { buffer: geometry.transforms } },
            { binding: 6, resource: { buffer: this.jobs } },
            { binding: 7, resource: { buffer: this.hits } },
            { binding: 8, resource: { buffer: this.extractSettings[readSlot]! } },
            { binding: 9, resource: { buffer: this.indirect[readSlot], offset: argsOffset, size: 16 } },
            ...extra
          ]
        })
      );
    }
    this.resolveCache = {
      bank0,
      directories: geometry.directories,
      transforms: geometry.transforms,
      extra: extra.map(e => e.resource),
      groups
    };
    return groups;
  }

  private getCachedTraceSet(globals: readonly GPUBindGroupEntry[]): CachedTraceSet {
    const resources = globals.map((e) => e.resource);
    for (let i = 0; i < this.traceCache.length; i++) {
      const entry = this.traceCache[i]!;
      if (sameResources(entry.globalsResources, resources)) {
        return entry;
      }
    }
    const [trace] = this.pipelines;
    const layout = trace.getBindGroupLayout(0);
    const waveGroups: GPUBindGroup[] = [];
    for (let wave = 0; wave < this.waveCapacity; wave++) {
      const readSlot = (wave & 1) as 0 | 1;
      const nextSlot = (1 - readSlot) as 0 | 1;
      const prevOffset = (wave >>> 1) * this.waveStride;
      const nextOffset = ((wave + 1) >>> 1) * this.waveStride;
      waveGroups.push(
        this.device.createBindGroup({
          layout,
          entries: [
            ...globals,
            { binding: 7, resource: { buffer: this.jobs } },
            { binding: 8, resource: { buffer: this.indirect[nextSlot], offset: nextOffset, size: GLASS_ALPHA_ARGS_BYTES } },
            { binding: 9, resource: { buffer: this.coverage } },
            { binding: 10, resource: { buffer: this.settings[readSlot]! } },
            { binding: 11, resource: { buffer: this.indirect[readSlot], offset: prevOffset, size: 16 } }
          ]
        })
      );
    }
    const pass0SpillGroup = this.device.createBindGroup({
      layout,
      entries: [
        ...globals,
        { binding: 7, resource: { buffer: this.jobs } },
        { binding: 8, resource: { buffer: this.indirect[0] } },
        { binding: 9, resource: { buffer: this.coverage } },
        { binding: 10, resource: { buffer: this.initialFullSettings } },
        { binding: 11, resource: { buffer: this.deferredConfig, offset: 0, size: 16 } }
      ]
    });
    const pass0NoSpillGroup = this.device.createBindGroup({
      layout,
      entries: [
        ...globals,
        { binding: 7, resource: { buffer: this.jobs } },
        { binding: 8, resource: { buffer: this.indirect[0], offset: 0, size: GLASS_ALPHA_ARGS_BYTES } },
        { binding: 9, resource: { buffer: this.coverage } },
        { binding: 10, resource: { buffer: this.initialFullSettings } },
        { binding: 11, resource: { buffer: this.reset, offset: 0, size: 16 } }
      ]
    });
    const created: CachedTraceSet = {
      globalsResources: resources,
      waveGroups,
      pass0SpillGroup,
      pass0NoSpillGroup,
      deferredTraceGroups: new Map()
    };
    if (this.traceCache.length >= 6) {
      this.traceCache.shift();
    }
    this.traceCache.push(created);
    return created;
  }

  private getDeferredTraceGroup(
    traceSet: CachedTraceSet,
    globals: readonly GPUBindGroupEntry[],
    sliceIndex: number,
    settings: GPUBuffer
  ): GPUBindGroup {
    let group = traceSet.deferredTraceGroups.get(sliceIndex);
    if (group === undefined) {
      const [trace] = this.pipelines;
      group = this.device.createBindGroup({
        layout: trace.getBindGroupLayout(0),
        entries: [
          ...globals,
          { binding: 7, resource: { buffer: this.jobs } },
          { binding: 8, resource: { buffer: this.indirect[0] } },
          { binding: 9, resource: { buffer: this.coverage } },
          { binding: 10, resource: { buffer: settings } },
          { binding: 11, resource: { buffer: this.deferredConfig, offset: 0, size: 16 } }
        ]
      });
      traceSet.deferredTraceGroups.set(sliceIndex, group);
    }
    return group;
  }

  private encodeWaveLoop(
    command: GPUCommandContext,
    pass: GPUComputePassEncoder,
    core: GPUBindGroup,
    materials: GiSceneMaterials,
    resolveGroups: readonly GPUBindGroup[],
    waveTraceGroups: readonly GPUBindGroup[],
    waves: number,
    feedback?: GPUBuffer
  ): GlassAlphaWaveArgs {
    const [trace] = this.pipelines;
    const count = this.tileCapacity * TILE_PIXELS;
    let args: GlassAlphaWaveArgs = { buffer: this.indirect[0], offset: 0 };
    let readSlot = 0 as 0 | 1;
    for (let wave = 0; wave < waves; wave++) {
      pass.setPipeline(this.attributes);
      pass.setBindGroup(0, resolveGroups[wave]!);
      pass.dispatchWorkgroupsIndirect(args.buffer, args.offset);
      materials.encode(
        command,
        this.hits,
        this.coverage,
        true,
        feedback,
        count,
        undefined,
        args.buffer,
        args.offset + GLASS_ALPHA_QUEUE_MATERIAL_ARGS_OFFSET,
        324,
        "Glass alpha",
        pass,
        0,
        0,
        args.buffer,
        args.offset + GLASS_ALPHA_NONEMPTY_ARGS_OFFSET
      );
      const next = (1 - readSlot) as 0 | 1;
      const nextArgs: GlassAlphaWaveArgs = {
        buffer: this.indirect[next],
        offset: ((wave + 1) >>> 1) * this.waveStride
      };
      pass.setPipeline(trace);
      pass.setBindGroup(0, waveTraceGroups[wave]!);
      pass.setBindGroup(1, core);
      pass.dispatchWorkgroupsIndirect(args.buffer, args.offset);
      args = nextArgs;
      readSlot = next;
    }
    return args;
  }

  /** Runs the admitted slice of the frame's active tile list.
   * The returned args retain remaining jobs after the final encoded wave. */
  encodeSlice(
    command: GPUCommandContext,
    query: GiSceneQuery,
    materials: GiSceneMaterials,
    globals: readonly GPUBindGroupEntry[],
    initialArgs: GPUBuffer,
    tileBase: number,
    waves: number,
    shadow: Parameters<GiSceneQuery["encodeInlineCore8ShadowGroup"]>[2],
    feedback?: GPUBuffer
  ): GlassAlphaWaveArgs | null {
    const count = this.tileCapacity * TILE_PIXELS;
    if (
      !Number.isSafeInteger(waves) || waves < 0 || waves > this.waveCapacity || count > materials.capacity ||
      !Number.isSafeInteger(tileBase) || tileBase < 0 || tileBase + this.tileCapacity > 65536
    ) {
      throw new RangeError("Glass continuation slice exceeds its input or material range");
    }
    const [trace, slice] = this.pipelines;
    const geometry = query.geometryAttributeResources;
    if (geometry === null || geometry.bankCount !== this.bankCount || query.hasWindGeometry !== this.withWpo || query.hasMissingSubtrees !== this.partial) return null;
    const core = query.encodeInlineCore8ShadowGroup(command, trace.getBindGroupLayout(1), shadow);
    if (core === null) return null;
    this.observe(command);
    const extra = core8AttributeWindEntries(query, command, geometry);
    if (extra === null) return null;
    const resolveGroups = this.getCachedResolveGroups(geometry, extra);
    const traceSet = this.getCachedTraceSet(globals);
    const initialSettings = command.allocateTransientBufferAndLoad(
      new Uint32Array([GLASS_ALPHA_INITIAL_RANGE_MODE, 0, count, tileBase]).buffer,
      GPUBufferUsage.UNIFORM
    );
    const sliceGroup = this.device.createBindGroup({
      layout: slice.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: initialArgs } },
        { binding: 1, resource: { buffer: this.sliceArgs } },
        { binding: 2, resource: { buffer: initialSettings } }
      ]
    });
    const firstTraceGroup = this.device.createBindGroup({
      layout: trace.getBindGroupLayout(0),
      entries: [
        ...globals,
        { binding: 7, resource: { buffer: this.jobs } },
        { binding: 8, resource: { buffer: this.indirect[0], offset: 0, size: GLASS_ALPHA_ARGS_BYTES } },
        { binding: 9, resource: { buffer: this.coverage } },
        { binding: 10, resource: { buffer: initialSettings } },
        { binding: 11, resource: { buffer: this.reset, offset: 0, size: 16 } }
      ]
    });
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
    const args = this.encodeWaveLoop(command, pass, core, materials, resolveGroups, traceSet.waveGroups, waves, feedback);
    pass.end();
    return args;
  }

  /**
   * Production main-frame scheduler: traces ALL active glass tiles in pass 0 so frames with
   * <= capacity Unknown-alpha pixels resolve in a single pass with zero slice fragmentation.
   * When totalTiles > tileCapacity and deferred spill is enabled, overflowed pixels stamp
   * GLASS_DEFERRED and spill their unique tiles into single-pass fused deferred slices that skip settled pixels.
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
    if (
      !Number.isSafeInteger(waves) || waves < 0 || waves > this.waveCapacity || count > materials.capacity ||
      !Number.isSafeInteger(totalTiles) || totalTiles < 0 || totalTiles > 65536
    ) {
      throw new RangeError("Glass continuation frame exceeds its input or material range");
    }
    const [trace] = this.pipelines;
    const geometry = query.geometryAttributeResources;
    if (geometry === null || geometry.bankCount !== this.bankCount || query.hasWindGeometry !== this.withWpo || query.hasMissingSubtrees !== this.partial) return null;
    const core = query.encodeInlineCore8ShadowGroup(command, trace.getBindGroupLayout(1), shadow);
    if (core === null) return null;
    this.observe(command);

    const lastOffset = Math.floor(waves / 2) * this.waveStride;
    const bankUsage = lastOffset + GLASS_ALPHA_ARGS_BYTES;
    const alternateUsage = waves > 0 ? Math.floor((waves - 1) / 2) * this.waveStride + GLASS_ALPHA_ARGS_BYTES : 0;
    const canSpill = this.maxDeferredTiles > 0 && totalTiles > this.tileCapacity;
    const requiredDeferredSlices = canSpill ? Math.ceil(totalTiles / this.tileCapacity) : 0;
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

    const extra = core8AttributeWindEntries(query, command, geometry);
    if (extra === null) return null;
    const resolveGroups = this.getCachedResolveGroups(geometry, extra);
    const traceSet = this.getCachedTraceSet(globals);
    const openPass = beginPass ?? ((label: string) => command.gpu_encoder.beginComputePass({ label }));
    const pass = openPass("Transparency/SolidGlassRefract");
    pass.setPipeline(trace);
    pass.setBindGroup(0, canSpill ? traceSet.pass0SpillGroup : traceSet.pass0NoSpillGroup);
    pass.setBindGroup(1, core);
    pass.dispatchWorkgroupsIndirect(initialArgs, 0);
    let finalArgs = this.encodeWaveLoop(command, pass, core, materials, resolveGroups, traceSet.waveGroups, waves, feedback);

    // Fuse deferred slices into the SAME compute pass via 1-thread in-pass admission & wave-bank reset
    // (eliminating inter-slice pass splits, copyBufferToBuffer, clearBuffer, and per-frame bind group churn).
    for (let d = 0; d < deferredSlices; d++) {
      const slot = this.getDeferredSlot(d);
      const deferredTraceGroup = this.getDeferredTraceGroup(traceSet, globals, d, slot.settings);
      pass.setPipeline(this.sliceResetPipeline);
      pass.setBindGroup(0, slot.sliceResetGroup);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(trace);
      pass.setBindGroup(0, deferredTraceGroup);
      pass.setBindGroup(1, core);
      pass.dispatchWorkgroupsIndirect(this.sliceArgs, 0);
      finalArgs = this.encodeWaveLoop(command, pass, core, materials, resolveGroups, traceSet.waveGroups, waves, feedback);
    }
    pass.end();

    return {
      finalArgs,
      deferredStatus,
      encodedSlices: 1 + deferredSlices,
      deferredSlices,
      wavesPerSlice: waves
    };
  }
}
