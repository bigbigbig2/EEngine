import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_PARAMETERS_WORD,
  VSM_DEPTH_RANGE_BYTE_OFFSET,
  VSM_IDENTITY_BYTE_OFFSET,
  VSM_FOOTPRINT_WORD,
  VSM_PROJECTION_CONSTANT_BYTES as VSM_ABI_BYTES
} from "../../gpu/GpuVsmProjectionAbi.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import {
  VSM_DEPTH_BOUNDS_WGSL,
  VSM_CASTER_SNAPSHOT_BYTES,
  VSM_CASTER_BOUNDS_CONSTANT_BYTES,
  VSM_CASTER_DAMAGE_RECORD_BYTES,
  VSM_CASTER_DAMAGE_HEADER_BYTES,
  VSM_RESIDENCY_INFLUENCE_WORDS
} from "../../shaders/vsm/vsm_depth_bounds.js";
import { VSM_CASTER_INVALIDATION_WGSL } from "../../shaders/vsm/vsm_caster_invalidation.js";
import { VSM_SPATIAL_COVERAGE_WGSL } from "../../shaders/vsm/vsm_spatial_coverage.js";
import {
  VSM_WPO_INACTIVE_FRAME,
  resolveVsmStreamingMinDepthQuantum,
  type VsmFoliageWpoFrame
} from "../../shaders/vsm/vsm_foliage_wpo.js";
import { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import type { VsmResources } from "./VsmResources.js";
import { packVsmProjection, type VsmDirectionalFrameConstants } from "./VsmProjection.js";
import type { VsmGenerationState } from "./VsmGeneration.js";

/** Exact float32 bit pattern, allocation-free on the per-frame upload path. */
const bitcastScratch = new Float32Array(1);
const bitcastWords = new Uint32Array(bitcastScratch.buffer);
function f32Bits(value: number): number {
  bitcastScratch[0] = value;
  return bitcastWords[0]!;
}

export class VsmDepthBoundsPass {
  async preparePipelines(): Promise<void> {
    await Promise.all([
      this.boundsPipeline.prepare(),
      this.publishPipeline.prepare(),
      this.dirtyPipeline.prepare(),
      this.spatialPipeline.prepare(),
      this.spatialPublication.prepare(),
      this.spatialReceiverPipeline.prepare(),
      this.spatialPrepareDeltaPipeline.prepare(),
      this.spatialDeltaCountsPipeline.prepare(),
      this.spatialDeltaSyncPipeline.prepare()
    ]);
  }

  private readonly constants: GPUBuffer;
  private scratch: GPUBuffer;
  private snapshots: GPUBuffer;
  private readonly unusedInput: GPUBuffer;
  private submittedSlots = new Uint32Array(0);
  private remap?: { previous: GPUBuffer; ordinals: GPUBuffer; workCount: number };
  private sources: GPUBuffer;
  private influences: GPUBuffer;
  private damages: GPUBuffer;
  private sourceWords = new Uint32Array(4);
  private influenceWords = new Uint32Array(VSM_RESIDENCY_INFLUENCE_WORDS);
  private sourceHeaderCount = 0;
  private submittedSourceWords = new Uint32Array(0);
  private submittedInfluenceWords = new Uint32Array(0);
  private sourceUploadRevision = 0;
  private submittedUploadRevision = -1;
  private submittedInstanceCount = -1;
  private submittedSpatialKey = "";
  private readonly dirtyConstants: GPUBuffer;
  private readonly spatialDeltaIndirect: GPUBuffer;
  private readonly dirtyLayout: GPUBindGroupLayout;
  private readonly dirtyPipeline: PreparedComputePipeline;
  private readonly layout: GPUBindGroupLayout;
  private readonly boundsPipeline: PreparedComputePipeline;
  private readonly publishPipeline: PreparedComputePipeline;
  private readonly spatialPipeline: PreparedComputePipeline;
  private readonly spatialPublication: PreparedComputePipeline;
  private readonly spatialReceiverPipeline: PreparedComputePipeline;
  private readonly spatialPrepareDeltaPipeline: PreparedComputePipeline;
  private readonly spatialDeltaCountsPipeline: PreparedComputePipeline;
  private readonly spatialDeltaSyncPipeline: PreparedComputePipeline;
  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.constants = device.createBuffer({
      label: "VSM/depth bounds constants",
      size: VSM_CASTER_BOUNDS_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.constants, "VsmDepthBoundsPass", "resident");
    this.scratch = device.createBuffer({
      label: "VSM/depth bounds partial",
      size: 32,
      usage: GPUBufferUsage.STORAGE
    });
    this.accounting?.trackBuffer(this.scratch, "VsmDepthBoundsPass", "work-cache");
    this.snapshots = this.createStorage("VSM/caster snapshot", VSM_CASTER_SNAPSHOT_BYTES);
    this.unusedInput = this.createStorage("VSM/unused topology inputs", VSM_CASTER_SNAPSHOT_BYTES);
    this.sources = this.createStorage("VSM/caster source stamps", 16);
    this.influences = this.createStorage(
      "VSM/residency influences",
      VSM_RESIDENCY_INFLUENCE_WORDS * Uint32Array.BYTES_PER_ELEMENT
    );
    this.damages = this.createStorage(
      "VSM/caster damages",
      VSM_CASTER_DAMAGE_HEADER_BYTES + VSM_CASTER_DAMAGE_RECORD_BYTES
    );
    this.dirtyConstants = device.createBuffer({
      label: "VSM/caster invalidation constants",
      size: VSM_ABI_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.dirtyConstants, "VsmDepthBoundsPass", "resident");
    this.spatialDeltaIndirect = device.createBuffer({
      label: "VSM/spatial delta indirect",
      size: 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.spatialDeltaIndirect, "VsmDepthBoundsPass", "work-cache");
    this.layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 10, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    });
    const module = device.createShaderModule({
      label: "VSM/stable depth bounds",
      code: VSM_DEPTH_BOUNDS_WGSL
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    this.boundsPipeline = new PreparedComputePipeline(device, {
      layout,
      compute: { module, entryPoint: "instance_bounds" }
    });
    this.publishPipeline = new PreparedComputePipeline(device, {
      layout,
      compute: { module, entryPoint: "publish_depth" }
    });
    this.dirtyLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        ...[1, 2, 3, 4, 5].map((binding) => ({
          binding,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" as GPUBufferBindingType }
        })),
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    });
    this.dirtyPipeline = new PreparedComputePipeline(device, {
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.dirtyLayout] }),
      compute: {
        module: device.createShaderModule({ code: VSM_CASTER_INVALIDATION_WGSL }),
        entryPoint: "main"
      }
    });
    const spatialModule = device.createShaderModule({ code: VSM_SPATIAL_COVERAGE_WGSL });
    this.spatialPipeline = new PreparedComputePipeline(device, {
      layout: "auto", compute: { module: spatialModule, entryPoint: "main" }
    });
    this.spatialPublication = new PreparedComputePipeline(device, {
      layout: "auto", compute: { module: spatialModule, entryPoint: "publish" }
    });
    this.spatialReceiverPipeline = new PreparedComputePipeline(device, {
      layout: "auto", compute: { module: spatialModule, entryPoint: "receiver_farthest_only" }
    });
    this.spatialPrepareDeltaPipeline = new PreparedComputePipeline(device, {
      layout: "auto", compute: { module: spatialModule, entryPoint: "prepare_delta" }
    });
    this.spatialDeltaCountsPipeline = new PreparedComputePipeline(device, {
      layout: "auto", compute: { module: spatialModule, entryPoint: "delta_counts" }
    });
    this.spatialDeltaSyncPipeline = new PreparedComputePipeline(device, {
      layout: "auto", compute: { module: spatialModule, entryPoint: "delta_sync_bits" }
    });
  }
  private createStorage(label: string, size: number): GPUBuffer {
    if (
      !Number.isSafeInteger(size) ||
      size > this.device.limits.maxStorageBufferBindingSize ||
      size > this.device.limits.maxBufferSize
    ) {
      throw new RangeError(`${label} exceeds negotiated capacity`);
    }
    const buffer = this.device.createBuffer({
      label,
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
    this.accounting?.trackBuffer(buffer, "VsmDepthBoundsPass", "work-cache");
    return buffer;
  }

  private retireAfterGpuDone(command: GPUCommandContext, buffer: GPUBuffer): void {
    this.accounting?.retirePhysical(buffer);
    command.destroyAfterGpuDone({
      destroy: () => {
        this.accounting?.destroyedPhysical(buffer);
        buffer.destroy();
      }
    });
  }
  prepareFrame(
    slots: Uint32Array,
    command: GPUCommandContext,
    state: VsmGenerationState,
    source?: GeometryPageStreamingRuntimeV1 | VirtualGeometryResidency
  ): void {
    const instanceCount = slots.length;
    const topologyChanged = slots.length !== this.submittedSlots.length ||
      ((state.rebuildDepth || state.fullInvalidate) && slots.some((slot, index) => slot !== this.submittedSlots[index]));
    const remapOrdinals = topologyChanged && !state.fullInvalidate ? this.mapPriorOrdinals(slots) : undefined;
    const workCount = remapOrdinals?.length ?? instanceCount;
    const groups = Math.max(1, Math.ceil(workCount / 64));
    const bytes = groups * 32;
    if (
      !Number.isSafeInteger(instanceCount) ||
      instanceCount < 0 ||
      groups > this.device.limits.maxComputeWorkgroupsPerDimension ||
      bytes > this.device.limits.maxStorageBufferBindingSize ||
      bytes > this.device.limits.maxBufferSize
    ) {
      throw new RangeError("VSM complete caster bounds exceed the supported reduction domain");
    }
    if (bytes > this.scratch.size) {
      const next = this.device.createBuffer({
        label: "VSM/depth bounds partial",
        size: bytes,
        usage: GPUBufferUsage.STORAGE
      });
      this.accounting?.trackBuffer(next, "VsmDepthBoundsPass", "work-cache");
      this.retireAfterGpuDone(command, this.scratch);
      this.scratch = next;
    }
    if (remapOrdinals || instanceCount * VSM_CASTER_SNAPSHOT_BYTES > this.snapshots.size) {
      const previous = this.snapshots;
      const next = this.createStorage("VSM/caster snapshot", Math.max(1, instanceCount) * VSM_CASTER_SNAPSHOT_BYTES);
      command.onFinished.addOne(() => {
        this.remap = undefined;
        this.accounting?.retirePhysical(previous);
        const drop = () => {
          this.accounting?.destroyedPhysical(previous);
          previous.destroy();
        };
        void command.gpuDone.then(drop, drop);
      });
      command.onAborted.addOne(() => {
        this.remap = undefined;
        this.snapshots = previous;
        this.accounting?.destroyedPhysical(next);
        next.destroy();
      });
      this.snapshots = next;
      if (remapOrdinals) {
        const ordinals = this.createStorage("VSM/topology remap", remapOrdinals.byteLength);
        this.retireAfterGpuDone(command, ordinals);
        command.writeBuffer(ordinals, 0, remapOrdinals.buffer, 0, remapOrdinals.byteLength);
        this.remap = { previous, ordinals, workCount };
      }
    }
    const damageBytes =
      VSM_CASTER_DAMAGE_HEADER_BYTES + Math.max(1, workCount) * VSM_CASTER_DAMAGE_RECORD_BYTES;
    if (damageBytes > this.damages.size) {
      const next = this.createStorage("VSM/caster damages", damageBytes);
      this.retireAfterGpuDone(command, this.damages);
      this.damages = next;
    }
    if (state.rebuildDepth || instanceCount !== this.submittedInstanceCount) {
      const visit = (callback: (residency: VirtualGeometryResidency) => void): void => {
        if (source instanceof GeometryPageStreamingRuntimeV1) {
          source.forEachResidency(callback);
        } else if (source !== undefined) {
          callback(source);
        }
      };
      let headers = 0;
      let assets = 0;
      visit((residency) => {
        if (!residency.publicationActive) {
          return;
        }
        headers = Math.max(headers, residency.productTableSlot + 1);
        assets += residency.assetContentRevisions.length;
      });
      const words = Math.max(4, headers * 4 + assets);
      if (words * 4 > this.sources.size) {
        const next = this.createStorage("VSM/caster source stamps", words * 4);
        this.retireAfterGpuDone(command, this.sources);
        this.sources = next;
        this.submittedSourceWords = new Uint32Array(0);
        this.sourceWords = new Uint32Array(words);
      }
      const influenceWordCount = words * VSM_RESIDENCY_INFLUENCE_WORDS;
      if (influenceWordCount * 4 > this.influences.size) {
        const next = this.createStorage("VSM/residency influences", influenceWordCount * 4);
        this.retireAfterGpuDone(command, this.influences);
        this.influences = next;
        this.submittedInfluenceWords = new Uint32Array(0);
        this.influenceWords = new Uint32Array(influenceWordCount);
      }
      this.sourceUploadRevision++;
      this.sourceWords.fill(0);
      this.influenceWords.fill(0);
      let offset = headers * 4;
      visit((residency) => {
        if (!residency.publicationActive) {
          return;
        }
        const revisions = residency.assetContentRevisions;
        this.sourceWords.set(
          [residency.productGeneration, residency.assetReferenceBegin, offset, revisions.length],
          residency.productTableSlot * 4
        );
        this.sourceWords.set(revisions, offset);
        const changes = residency.residencyInfluences();
        command.onFinished.addOne(() => residency.acknowledgeResidencyInfluences(changes));
        const fallback = new Set<number>();
        const written = new Set<number>();
        for (const change of changes) {
          const index = offset + change.assetIndex;
          if (change.assetIndex < 0 || change.assetIndex >= revisions.length) {
            throw new RangeError("VSM residency influence exceeds its asset domain");
          }
          const base = index * VSM_RESIDENCY_INFLUENCE_WORDS;
          if (change.fullAsset || change.revision !== revisions[change.assetIndex]) {
            fallback.add(index);
            this.influenceWords.fill(0, base, base + VSM_RESIDENCY_INFLUENCE_WORDS);
          }
          if (fallback.has(index)) continue;
          const prior = new Float32Array(this.influenceWords.buffer, base * 4, VSM_RESIDENCY_INFLUENCE_WORDS);
          const hasPrior = written.has(index);
          for (let axis = 0; axis < 3; axis++) {
            this.influenceWords[base + axis] = f32Bits(
              hasPrior ? Math.min(prior[axis]!, change.min[axis]!) : change.min[axis]!
            );
            this.influenceWords[base + 4 + axis] = f32Bits(
              hasPrior ? Math.max(prior[4 + axis]!, change.max[axis]!) : change.max[axis]!
            );
          }
          this.influenceWords[base + 3] = change.revision;
          this.influenceWords[base + 7] = residency.productGeneration;
          written.add(index);
        }
        offset += revisions.length;
      });
      this.sourceHeaderCount = headers;
    }
    const publishedSlots = topologyChanged ? slots.slice() : this.submittedSlots;
    command.onFinished.addOne(() => {
      this.submittedSlots = publishedSlots;
      this.submittedInstanceCount = instanceCount;
    });
  }
  private mapPriorOrdinals(slots: Uint32Array): Uint32Array<ArrayBuffer> {
    const previous = new Map<number, number>();
    for (let index = 0; index < this.submittedSlots.length; index++) {
      previous.set(this.submittedSlots[index]!, index);
    }
    const retained = new Uint32Array(slots.length);
    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index]!;
      retained[index] = previous.get(slot) ?? 0xffffffff;
      previous.delete(slot);
    }
    const result = new Uint32Array(slots.length + previous.size);
    result.set(retained);
    let index = slots.length;
    for (const ordinal of previous.values()) {
      result[index++] = ordinal;
    }
    return result;
  }
  addToGraph(
    graph: FrameGraph,
    input: {
      resources: VsmResources;
      frame: VsmDirectionalFrameConstants;
      state: VsmGenerationState;
      instances: ResourceId;
      activeSlots: ResourceId;
      instanceCount: number;
      contentVersion: ResourceId;
      firstView?: boolean;
      deferReceiverDepth?: boolean;
      wpo?: VsmFoliageWpoFrame;
    }
  ): { depthRange: ResourceId; contentVersion: ResourceId } {
    const activeSlots = input.activeSlots;
    const product = graph.import_resource(
      "VSM/stable depth range",
      { kind: "imported" },
      input.resources.depthRange!
    );
    const pages = graph.import_resource(
      "VSM/caster invalidation pages",
      { kind: "imported" },
      input.resources.pageTable!
    );
    const metas = graph.import_resource(
      "VSM/caster invalidation slots",
      { kind: "imported" },
      input.resources.metaTable!
    );
    const mutation = graph.import_resource(
      "VSM/caster descriptor mutations",
      { kind: "imported" },
      input.resources.getBuffer("descriptorMutations")!
    );
    const spatial = graph.import_resource("VSM/spatial coverage", { kind: "imported" }, input.resources.getBuffer("spatialCoverage")!);
    const spatialCountsRes = graph.import_resource("VSM/spatial coverage counts", { kind: "imported" }, input.resources.getBuffer("spatialCoverageCounts")!);
    const produce = graph.add("VSM/caster content invalidation", input, (data, resolved, context) => {
      if (data.firstView === false) {
        return;
      }
      const remap = this.remap;
      const filter = data.frame.settings?.filterMode ?? "stable-pcf";
      const deferral = data.deferReceiverDepth && (data.frame.settings?.debugView ?? "none") === "none"
        ? filter === "point" ? 1 : filter === "stable-pcf" && data.resources.capabilities.border >= 4 ? 2 : 0
        : 0;
      const wpo = data.wpo ?? VSM_WPO_INACTIVE_FRAME;
      const wpoSpatialKey = wpo.enabled
        ? `${wpo.origin[0].toFixed(2)},${wpo.origin[1].toFixed(2)},${wpo.origin[2].toFixed(2)}/${wpo.disableDistance}/${wpo.maxDisplacement}`
        : "off";
      const spatialKey = `${data.frame.namespace}/${data.frame.projectionEpoch}/${data.frame.settings?.lightSize ?? 1}/${deferral}/${wpoSpatialKey}/${data.frame.clipOriginExtent.flat().join(",")}`;
      // R2.06: Split full spatial coverage rebuild (projection/clip/lightSize/deferral/WPO-config)
      // from incremental per-page refcounted local deltas (caster motion, addition, removal).
      const fullSpatialRebuild =
        spatialKey !== this.submittedSpatialKey ||
        data.state.fullInvalidate ||
        data.state.pageQuantumChanged ||
        data.state.wpoConfigChanged;
      const incrementalSpatialDelta =
        !fullSpatialRebuild && (data.state.rebuildDepth || data.state.rebuildDepthRange || remap !== undefined);
      if (!data.state.rebuildDepth && !fullSpatialRebuild && !incrementalSpatialDelta) {
        (context.encoder as GPUCommandContext).diagnostics?.counterNotApplicable(
          "vsmDirtyPagesInvalidated",
          "Unchanged caster source: invalidation producer intentionally skipped"
        );
        return;
      }
      const command = context.encoder as GPUCommandContext;
      const workCount = remap?.workCount ?? data.instanceCount;
      const groups = Math.max(1, Math.ceil(workCount / 64));
      const packed = new ArrayBuffer(VSM_CASTER_BOUNDS_CONSTANT_BYTES);
      const packedFloats = new Float32Array(packed);
      const packedWords = new Uint32Array(packed);
      packedFloats.set(data.frame.lightView);
      packedWords.set(
        [
          workCount,
          data.instanceCount,
          groups,
          Number(data.state.fullInvalidate)
        ],
        16
      );
      const rebuildRange = data.state.rebuildDepthRange || remap !== undefined;
      packedWords.set(
        [Number(data.state.invalidateMask), this.sourceHeaderCount, Number(rebuildRange), Number(remap !== undefined)],
        20
      );
      packedFloats.set(
        wpo.enabled
          ? [wpo.origin[0], wpo.origin[1], wpo.origin[2], wpo.disableDistance]
          : [0, 0, 0, 0],
        24
      );
      packedFloats.set(
        wpo.enabled
          ? [wpo.maxDisplacement, wpo.fadeRatio, wpo.separateStaticDynamic ? 1 : 0, wpo.windTicked ? 1 : 0]
          : [0, wpo.fadeRatio, wpo.separateStaticDynamic ? 1 : 0, 0],
        28
      );
      const maxClipExtent = data.frame.clipOriginExtent.at(-1)?.[2] ?? 0;
      const minDepthQuantum = resolveVsmStreamingMinDepthQuantum(
        maxClipExtent,
        Boolean(data.frame.streamingActive) || this.sourceHeaderCount > 0
      );
      packedFloats.set([minDepthQuantum, 0, 0, 0], 32);
      command.writeBuffer(this.constants, 0, packed, 0, VSM_CASTER_BOUNDS_CONSTANT_BYTES);
      if (this.sourceUploadRevision !== this.submittedUploadRevision) {
        const revision = this.sourceUploadRevision;
        const uploadChanges = (buffer: GPUBuffer, current: Uint32Array, submitted: Uint32Array) => {
          const ranges: number[] = [];
          for (let word = 0; word < current.length; word++) {
            if (word < submitted.length && current[word] === submitted[word]) {
              continue;
            }
            const previous = ranges.length - 1;
            if (previous >= 0 && word - ranges[previous]! <= 16) {
              ranges[previous] = word + 1;
            } else {
              ranges.push(word, word + 1);
            }
          }
          // Many tiny upload/copy commands cost more than one sequential write.
          // Coalescing changes transfer granularity, never the committed values.
          if (ranges.length > 64) {
            command.writeBuffer(buffer, 0, current.buffer as ArrayBuffer, 0, current.byteLength);
          } else {
            for (let range = 0; range < ranges.length; range += 2) {
              const begin = ranges[range]!,
                end = ranges[range + 1]!;
              command.writeBuffer(
                buffer,
                begin * 4,
                current.buffer as ArrayBuffer,
                begin * 4,
                (end - begin) * 4
              );
            }
          }
        };
        uploadChanges(this.sources, this.sourceWords, this.submittedSourceWords);
        uploadChanges(this.influences, this.influenceWords, this.submittedInfluenceWords);
        const submittedSources = this.sourceWords.slice();
        const submittedInfluences = this.influenceWords.slice();
        command.onFinished.addOne(() => {
          this.submittedSourceWords = submittedSources;
          this.submittedInfluenceWords = submittedInfluences;
          this.submittedUploadRevision = revision;
        });
      }
      command.clearBuffer(this.damages, 0, VSM_CASTER_DAMAGE_HEADER_BYTES);
      const group = this.device.createBindGroup({
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: this.constants } },
          { binding: 1, resource: { buffer: resolved.get(data.instances) as GPUBuffer } },
          { binding: 8, resource: { buffer: resolved.get(activeSlots) as GPUBuffer } },
          { binding: 2, resource: { buffer: this.scratch } },
          { binding: 3, resource: { buffer: resolved.get(product) as GPUBuffer } },
          { binding: 4, resource: { buffer: this.snapshots } },
          { binding: 5, resource: { buffer: this.sources } },
          { binding: 6, resource: { buffer: this.damages } },
          { binding: 7, resource: { buffer: this.influences } },
          { binding: 9, resource: { buffer: remap?.previous ?? this.unusedInput } },
          { binding: 10, resource: { buffer: remap?.ordinals ?? this.unusedInput } }
        ]
      });
      // V2-W1: Hoist all CPU buffer writes/clears ahead of compute encoding so all 2-5 stages share ONE GPUComputePassEncoder.
      const projection = packVsmProjection(data.frame);
      const caps = data.resources.capabilities;
      const projectionWords = new Uint32Array(projection);
      projectionWords.set(
        [caps.virtualPagesPerAxis, caps.atlasPagesPerAxis, caps.pageSize, caps.border],
        VSM_DIMENSIONS_WORD
      );
      projectionWords.set(
        [data.frame.generation, caps.residentSlots, data.state.frameSerial, deferral],
        VSM_CONTROL_WORD
      );
      projectionWords[VSM_IDENTITY_BYTE_OFFSET / 4 + 2] = wpo.separateStaticDynamic ? 1 : 0;
      command.writeBuffer(this.dirtyConstants, 0, projection, 0, projection.byteLength);

      let spatialUniform: GPUBuffer | null = null;
      let spatialCoverage: GPUBuffer | null = null;
      let spatialCounts: GPUBuffer | null = null;
      if (fullSpatialRebuild || incrementalSpatialDelta) {
        const spatialConstants = packVsmProjection(data.frame);
        const spatialWords = new Uint32Array(spatialConstants);
        const spatialFloats = new Float32Array(spatialConstants);
        spatialWords.set([caps.virtualPagesPerAxis, 0, caps.pageSize, caps.border], VSM_DIMENSIONS_WORD);
        spatialWords.set([caps.clipLevels, data.instanceCount, Number(deferral !== 0), 0], VSM_CONTROL_WORD);
        spatialFloats[VSM_PARAMETERS_WORD + 3] = data.frame.settings?.lightSize ?? 1;
        spatialFloats.set(
          wpo.enabled
            ? [wpo.origin[0], wpo.origin[1], wpo.origin[2], wpo.disableDistance]
            : [0, 0, 0, 0],
          VSM_FOOTPRINT_WORD
        );
        spatialFloats.set(
          wpo.enabled ? [wpo.maxDisplacement, wpo.fadeRatio, 0, 0] : [0, wpo.fadeRatio, 0, 0],
          VSM_DEPTH_RANGE_BYTE_OFFSET / 4
        );
        spatialUniform = command.allocateTransientBuffer(GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, spatialConstants.byteLength);
        command.writeBuffer(spatialUniform, 0, spatialConstants, 0, spatialConstants.byteLength);
        spatialCoverage = resolved.get(spatial) as GPUBuffer;
        spatialCounts = resolved.get(spatialCountsRes) as GPUBuffer;
        if (fullSpatialRebuild) {
          command.clearBuffer(spatialCoverage);
          command.clearBuffer(spatialCounts);
        } else if (deferral !== 0) {
          // Incremental path preserves all refcounted bits; clear only the 8-byte receiver_farthest/unknown header.
          command.clearBuffer(spatialCoverage, 4, 8);
        }
      }

      const pass = beginNativeComputePass(command, 202, { label: "VSM/caster bounds & dirty slots" });
      if (data.state.rebuildDepth || rebuildRange) {
        pass.setPipeline(this.boundsPipeline.requirePrepared());
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(groups);
        if (rebuildRange) {
          pass.setPipeline(this.publishPipeline.requirePrepared());
          pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(1);
        }
      }
      if (fullSpatialRebuild && spatialUniform !== null && spatialCoverage !== null && spatialCounts !== null) {
        const pipeline = this.spatialPipeline.requirePrepared();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: spatialUniform } },
          { binding: 1, resource: { buffer: resolved.get(data.instances) as GPUBuffer } },
          { binding: 2, resource: { buffer: resolved.get(activeSlots) as GPUBuffer } },
          { binding: 3, resource: { buffer: spatialCoverage } },
          { binding: 4, resource: { buffer: spatialCounts } }
        ] }));
        pass.dispatchWorkgroups(Math.max(1, Math.ceil(data.instanceCount / 64)));
        const publication = this.spatialPublication.requirePrepared();
        pass.setPipeline(publication);
        pass.setBindGroup(0, this.device.createBindGroup({ layout: publication.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: spatialUniform } }, { binding: 3, resource: { buffer: spatialCoverage } }
        ] }));
        pass.dispatchWorkgroups(Math.ceil(Math.ceil(caps.virtualEntryCount / 32) / 64));
        data.resources.noteSpatialUpdate(command);
        command.onFinished.addOne(() => { this.submittedSpatialKey = spatialKey; });
      } else if (incrementalSpatialDelta && spatialUniform !== null && spatialCoverage !== null && spatialCounts !== null) {
        if (deferral !== 0) {
          const rxPipe = this.spatialReceiverPipeline.requirePrepared();
          pass.setPipeline(rxPipe);
          pass.setBindGroup(0, this.device.createBindGroup({ layout: rxPipe.getBindGroupLayout(0), entries: [
            { binding: 0, resource: { buffer: spatialUniform } },
            { binding: 1, resource: { buffer: resolved.get(data.instances) as GPUBuffer } },
            { binding: 2, resource: { buffer: resolved.get(activeSlots) as GPUBuffer } },
            { binding: 3, resource: { buffer: spatialCoverage } }
          ] }));
          pass.dispatchWorkgroups(Math.max(1, Math.ceil(data.instanceCount / 64)));
        }
        const prepPipe = this.spatialPrepareDeltaPipeline.requirePrepared();
        pass.setPipeline(prepPipe);
        pass.setBindGroup(0, this.device.createBindGroup({ layout: prepPipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: spatialUniform } },
          { binding: 3, resource: { buffer: spatialCoverage } },
          { binding: 5, resource: { buffer: this.damages } },
          { binding: 6, resource: { buffer: this.spatialDeltaIndirect } }
        ] }));
        pass.dispatchWorkgroups(1);
        const countPipe = this.spatialDeltaCountsPipeline.requirePrepared();
        pass.setPipeline(countPipe);
        pass.setBindGroup(0, this.device.createBindGroup({ layout: countPipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: spatialUniform } },
          { binding: 4, resource: { buffer: spatialCounts } },
          { binding: 5, resource: { buffer: this.damages } }
        ] }));
        pass.dispatchWorkgroupsIndirect(this.spatialDeltaIndirect, 0);
        const syncPipe = this.spatialDeltaSyncPipeline.requirePrepared();
        pass.setPipeline(syncPipe);
        pass.setBindGroup(0, this.device.createBindGroup({ layout: syncPipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: spatialUniform } },
          { binding: 3, resource: { buffer: spatialCoverage } },
          { binding: 4, resource: { buffer: spatialCounts } },
          { binding: 5, resource: { buffer: this.damages } },
          { binding: 7, resource: { buffer: data.resources.getBuffer("descriptorMutations")! } }
        ] }));
        pass.dispatchWorkgroupsIndirect(this.spatialDeltaIndirect, 0);
        const publication = this.spatialPublication.requirePrepared();
        pass.setPipeline(publication);
        pass.setBindGroup(0, this.device.createBindGroup({ layout: publication.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: spatialUniform } }, { binding: 3, resource: { buffer: spatialCoverage } }
        ] }));
        pass.dispatchWorkgroupsIndirect(this.spatialDeltaIndirect, 16);
        data.resources.noteSpatialDelta(command);
      }
      pass.setPipeline(this.dirtyPipeline.requirePrepared());
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: this.dirtyLayout,
          entries: [
            { binding: 0, resource: { buffer: this.dirtyConstants } },
            { binding: 1, resource: { buffer: resolved.get(pages) as GPUBuffer } },
            { binding: 2, resource: { buffer: resolved.get(metas) as GPUBuffer } },
            { binding: 3, resource: { buffer: resolved.get(data.contentVersion) as GPUBuffer } },
            { binding: 4, resource: { buffer: this.damages } },
            { binding: 5, resource: { buffer: data.resources.getBuffer("descriptorMutations")! } },
            { binding: 6, resource: { buffer: resolved.get(spatial) as GPUBuffer } },
            { binding: 7, resource: { buffer: resolved.get(product) as GPUBuffer } }
          ]
        })
      );
      pass.dispatchWorkgroups(Math.ceil(caps.residentSlots / 64));
      pass.end();
      // Publication amplification numerator: pages invalidated by caster damage.
      // Caster invalidation writes word 3 of the damage header in this pass.
      command.diagnostics?.copyCounter("vsmDirtyPagesInvalidated", this.damages, 12);
    });
    produce.read(input.instances);
    produce.read(activeSlots);
    produce.write(mutation);
    produce.write(spatial);
    produce.write(spatialCountsRes);
    produce.write(pages);
    produce.write(metas);
    produce.make_side_effect();
    return { depthRange: produce.write(product), contentVersion: produce.write(input.contentVersion) };
  }
  destroy(): void {
    for (const buffer of [
      this.constants,
      this.scratch,
      this.snapshots,
      this.unusedInput,
      this.sources,
      this.influences,
      this.damages,
      this.dirtyConstants,
      this.spatialDeltaIndirect
    ]) {
      this.accounting?.destroyedPhysical(buffer);
      buffer.destroy();
    }
  }
}
