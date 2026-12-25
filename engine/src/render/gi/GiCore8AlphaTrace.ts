import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  GI_CORE8_ALPHA_INDIRECT_BYTES,
  GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES,
  GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET,
  GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET,
  GI_CORE8_ALPHA_QUERY_WGSL,
  GI_CORE8_ALPHA_STATE_BYTES,
  GI_CORE8_ALPHA_STEP_WGSL,
  giCore8AlphaResetIndirectWgsl
} from "../../shaders/gi/gi_core8_alpha.js";
import { GI_CWBVH8_WORKGROUP } from "../../shaders/gi/gi_cwbvh8.js";
import { GI_MAX_MASK_CONTINUATION_STEPS } from "../../shaders/gi/gi_mask_continuation.js";
import { GI_SCENE_MATERIAL_BYTES, GI_SCENE_MATERIAL_WORKGROUP } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

const TOTAL_WAVES = GI_MAX_MASK_CONTINUATION_STEPS + 1;
const SLOTS_PER_BANK = Math.ceil(TOTAL_WAVES / 2);

type Pipelines = readonly [
  traceFirst: GPUComputePipeline,
  traceResume: GPUComputePipeline,
  finalize: GPUComputePipeline,
  resetIndirect: GPUComputePipeline
];
const pipelinesByDevice = new WeakMap<GPUDevice, Map<number, Promise<Pipelines>>>();

interface CachedBatchBindGroups {
  readonly rays: GPUBuffer;
  readonly state: GPUBuffer;
  readonly count: number;
  readonly firstDispatch: GPUBuffer | undefined;
  readonly firstTraceGroup: GPUBindGroup;
  readonly resumeTraceGroups: readonly GPUBindGroup[];
  readonly finalizeGroup: GPUBindGroup;
}

export interface GiCore8AlphaEncodeOptions {
  /** Reuse caller's active compute pass so all waves execute with zero pass splits. */
  readonly sharedPass?: GPUComputePassEncoder;
  /** Skip `materials.resetGatedDispatchArgs(command)` when the caller already cleared it before `sharedPass`. */
  readonly skipMaterialsReset?: boolean;
}

/** Sparse optical batches use the same resident geometry and material set as the caller.
 * All waves execute inside a single compute pass with zero full-buffer state clears:
 * wave 0 overwrites active lanes from cursor=0 and an in-pass gated reset restores
 * indirect slots only when wave 0 emitted at least one alpha candidate. */
export class GiCore8AlphaTrace extends GiGpuOwner {
  private readonly hits: GPUBuffer;
  /** Actual directory/triangle record for a qualified compact hit; identity.x
   * is coverage-activity, use state.compact.y to qualify the final result. */
  get resultGeometry(): GPUBuffer { return this.hits; }
  private readonly coverage: GPUBuffer;
  private readonly indirect: readonly [GPUBuffer, GPUBuffer];
  private readonly directLimit: GPUBuffer;
  private readonly waveStride: number;
  private readonly resetGroup: GPUBindGroup;
  // Auto-layout getBindGroupLayout() can return a fresh JS handle each call.
  // Keep each pipeline's own immutable layout identity for the query's cache.
  private readonly firstCoreLayout: GPUBindGroupLayout;
  private readonly resumeCoreLayout: GPUBindGroupLayout;
  private readonly batchGroupCache: CachedBatchBindGroups[] = [];

  private constructor(
    device: GPUDevice,
    private readonly pipelines: Pipelines,
    readonly capacity: number,
    waveStride: number,
    accounting?: ResourceAccounting
  ) {
    const bankBytes = SLOTS_PER_BANK * waveStride;
    super(
      device,
      "Core8 alpha trace",
      capacity * (GI_SCENE_HIT_BYTES + GI_SCENE_MATERIAL_BYTES) + 2 * bankBytes + 16,
      accounting
    );
    this.waveStride = waveStride;
    try {
      this.firstCoreLayout = pipelines[0].getBindGroupLayout(1);
      this.resumeCoreLayout = pipelines[1].getBindGroupLayout(1);
      this.hits = this.allocate("candidate hits", capacity * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE);
      this.coverage = this.allocate("coverage", capacity * GI_SCENE_MATERIAL_BYTES, GPUBufferUsage.STORAGE);
      const indirectUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST;
      this.indirect = [
        this.allocate("continuation A", bankBytes, indirectUsage),
        this.allocate("continuation B", bankBytes, indirectUsage)
      ];
      const emptyBank = new Uint32Array(bankBytes / 4);
      const strideWords = waveStride / 4;
      for (let s = 0; s < SLOTS_PER_BANK; s++) {
        emptyBank.set([0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0], s * strideWords);
      }
      device.queue.writeBuffer(this.indirect[0], 0, emptyBank);
      device.queue.writeBuffer(this.indirect[1], 0, emptyBank);
      this.directLimit = this.allocate("direct batch limit", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(this.directLimit, 0, new Uint32Array([0, 0, 0, capacity]));
      this.resetGroup = device.createBindGroup({
        layout: pipelines[3].getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.indirect[0] } },
          { binding: 1, resource: { buffer: this.indirect[1] } }
        ]
      });
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(device: GPUDevice, capacity: number, accounting?: ResourceAccounting): Promise<GiCore8AlphaTrace> {
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      capacity * GI_SCENE_HIT_BYTES > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) ||
      Math.ceil(capacity / Math.min(GI_CWBVH8_WORKGROUP, GI_SCENE_MATERIAL_WORKGROUP)) >
        device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("Core8 alpha batch exceeds its device capacity");
    }
    const alignment = Math.max(device.limits.minUniformBufferOffsetAlignment, device.limits.minStorageBufferOffsetAlignment);
    const waveStride = Math.ceil(GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES / alignment) * alignment;
    let byStride = pipelinesByDevice.get(device);
    if (byStride === undefined) {
      byStride = new Map();
      pipelinesByDevice.set(device, byStride);
    }
    let pending = byStride.get(waveStride);
    if (pending === undefined) {
      const queue = PipelineCompilationQueue.forDevice(device);
      const queryModule = device.createShaderModule({ label: "Core8 alpha candidate", code: GI_CORE8_ALPHA_QUERY_WGSL });
      const stepModule = device.createShaderModule({ label: "Core8 alpha finalize", code: GI_CORE8_ALPHA_STEP_WGSL });
      const resetModule = device.createShaderModule({
        label: "Core8 alpha reset indirect",
        code: giCore8AlphaResetIndirectWgsl(SLOTS_PER_BANK, waveStride / 4)
      });
      const compile = (label: string, module: GPUShaderModule, entryPoint: string) =>
        queue.run(
          () => device.createComputePipelineAsync({ label, layout: "auto", compute: { module, entryPoint } }),
          label
        );
      pending = Promise.all([
        compile("Core8 alpha candidate wave 0", queryModule, "core8_alpha_query_first"),
        compile("Core8 alpha resume wave", queryModule, "core8_alpha_resume"),
        compile("Core8 alpha finalize", stepModule, "core8_alpha_finalize"),
        compile("Core8 alpha reset indirect", resetModule, "core8_alpha_reset_indirect")
      ]);
      byStride.set(waveStride, pending);
      const mapRef = byStride;
      void pending.catch(() => mapRef.delete(waveStride));
    }
    return new GiCore8AlphaTrace(device, await pending, capacity, waveStride, accounting);
  }

  private getBatchBindGroups(
    rays: GPUBuffer,
    state: GPUBuffer,
    count: number,
    firstDispatch: GPUBuffer | undefined
  ): CachedBatchBindGroups {
    for (let i = 0; i < this.batchGroupCache.length; i++) {
      const entry = this.batchGroupCache[i]!;
      if (entry.rays === rays && entry.state === state && entry.count === count && entry.firstDispatch === firstDispatch) {
        return entry;
      }
    }
    const [traceFirst, traceResume, finalize] = this.pipelines;
    const rayRange = { buffer: rays, size: count * GI_SCENE_RAY_BYTES };
    const hitRange = { buffer: this.hits, size: count * GI_SCENE_HIT_BYTES };
    const stateRange = { buffer: state, size: count * GI_CORE8_ALPHA_STATE_BYTES };
    const coverageRange = { buffer: this.coverage, size: count * GI_SCENE_MATERIAL_BYTES };
    const limitRange = { buffer: firstDispatch ?? this.directLimit, size: 16 };
    const mkTraceGroup = (pipeline: GPUComputePipeline, bank: 0 | 1, slot: number) =>
      this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: rayRange },
          { binding: 1, resource: hitRange },
          { binding: 2, resource: stateRange },
          { binding: 3, resource: coverageRange },
          { binding: 4, resource: limitRange },
          {
            binding: 5,
            resource: {
              buffer: this.indirect[bank],
              offset: slot * this.waveStride,
              size: GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES
            }
          }
        ]
      });
    const firstTraceGroup = mkTraceGroup(traceFirst, 0, 0);
    const resumeTraceGroups: GPUBindGroup[] = [];
    for (let wave = 1; wave < TOTAL_WAVES; wave++) {
      const outBank = (wave & 1) as 0 | 1;
      const outSlot = wave >>> 1;
      resumeTraceGroups.push(mkTraceGroup(traceResume, outBank, outSlot));
    }
    const finalizeGroup = this.device.createBindGroup({
      layout: finalize.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: hitRange },
        { binding: 1, resource: coverageRange },
        { binding: 2, resource: stateRange },
        { binding: 3, resource: limitRange }
      ]
    });
    const created: CachedBatchBindGroups = {
      rays,
      state,
      count,
      firstDispatch,
      firstTraceGroup,
      resumeTraceGroups,
      finalizeGroup
    };
    if (this.batchGroupCache.length >= 4) {
      this.batchGroupCache.shift();
    }
    this.batchGroupCache.push(created);
    return created;
  }

  /** Freeze the actual Core8 source copies and groups before a consumer opens a
   * shared compute pass; first-use metadata copies must not occur inside it. */
  prepare(command: GPUCommandContext, query: GiSceneQuery,
    shadow?: Parameters<GiSceneQuery["encodeInlineCore8ShadowGroup"]>[2]): boolean {
    const options = shadow !== undefined ? { ...shadow, smoothNormals: shadow.smoothNormals ?? false } : { smoothNormals: false };
    return query.encodeInlineCore8ShadowGroup(command,this.firstCoreLayout,options) !== null &&
      query.encodeInlineCore8ShadowGroup(command,this.resumeCoreLayout,options) !== null;
  }
  /** Writes a compact query result in each state record. The caller owns admission
   * and keeps its geometry and Native material generations frozen until submission.
   * A GPU producer may supply immutable first-wave args. The first vec4u contains
   * the 64-wide dispatch and logical ray count; the second holds the 32-wide material dispatch. */
  encode(
    command: GPUCommandContext,
    query: GiSceneQuery,
    materials: GiSceneMaterials,
    rays: GPUBuffer,
    state: GPUBuffer,
    count: number,
    firstDispatch?: GPUBuffer,
    feedback?: GPUBuffer,
    shadow?: Parameters<GiSceneQuery["encodeInlineCore8ShadowGroup"]>[2],
    options?: GiCore8AlphaEncodeOptions
  ): boolean {
    if (count === 0) return true;
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > this.capacity ||
      count > materials.capacity ||
      rays.size < count * GI_SCENE_RAY_BYTES ||
      state.size < count * GI_CORE8_ALPHA_STATE_BYTES ||
      (firstDispatch !== undefined &&
        (firstDispatch.size < GI_CORE8_ALPHA_INDIRECT_BYTES ||
          (firstDispatch.usage & (GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT)) !==
            (GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT)))
    ) {
      throw new RangeError("Core8 alpha batch exceeds its admitted buffers");
    }
    const [traceFirst, traceResume, finalize, resetIndirect] = this.pipelines;
    const coreFirst = query.encodeInlineCore8ShadowGroup(
      command,
      this.firstCoreLayout,
      shadow !== undefined ? { ...shadow, smoothNormals: shadow.smoothNormals ?? false } : { smoothNormals: false }
    );
    const coreResume = query.encodeInlineCore8ShadowGroup(
      command,
      this.resumeCoreLayout,
      shadow !== undefined ? { ...shadow, smoothNormals: shadow.smoothNormals ?? false } : { smoothNormals: false }
    );
    if (coreFirst === null || coreResume === null) return false;
    this.observe(command);

    const groups = Math.ceil(count / GI_CWBVH8_WORKGROUP);
    const cached = this.getBatchBindGroups(rays, state, count, firstDispatch);
    const sharedPass = options?.sharedPass;
    if (sharedPass === undefined && options?.skipMaterialsReset !== true) {
      materials.resetGatedDispatchArgs(command);
    }
    const pass = sharedPass ?? command.gpu_encoder.beginComputePass({ label: "Core8 alpha trace" });

    // Wave 0: trace from cursor=0 (zero clearBuffer(state)), resolve attributes & evaluate coverage only if candidates > 0.
    pass.setPipeline(traceFirst);
    pass.setBindGroup(0, cached.firstTraceGroup);
    pass.setBindGroup(1, coreFirst);
    if (firstDispatch === undefined) {
      pass.dispatchWorkgroups(groups);
    } else {
      pass.dispatchWorkgroupsIndirect(firstDispatch, 0);
    }
    let candBuf = this.indirect[0];
    let candOffset = 0;
    query.encodeHitAttributes(command, rays, this.hits, count, pass, 0, 0, candBuf, candOffset);
    materials.encode(
      command,
      this.hits,
      this.coverage,
      true,
      feedback,
      count,
      undefined,
      candBuf,
      candOffset + GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET,
      324,
      "Core8 alpha",
      pass,
      0,
      0,
      candBuf,
      candOffset + GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET
    );

    // Waves 1..6: fused step + next-candidate trace inside the same compute pass.
    for (let wave = 1; wave < TOTAL_WAVES; wave++) {
      const nextBank = (wave & 1) as 0 | 1;
      const nextSlot = wave >>> 1;
      const nextBuf = this.indirect[nextBank];
      const nextOffset = nextSlot * this.waveStride;
      pass.setPipeline(traceResume);
      pass.setBindGroup(0, cached.resumeTraceGroups[wave - 1]!);
      pass.setBindGroup(1, coreResume);
      pass.dispatchWorkgroupsIndirect(candBuf, candOffset);
      query.encodeHitAttributes(command, rays, this.hits, count, pass, 0, 0, nextBuf, nextOffset);
      materials.encode(
        command,
        this.hits,
        this.coverage,
        true,
        feedback,
        count,
        undefined,
        nextBuf,
        nextOffset + GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET,
        324,
        "Core8 alpha",
        pass,
        0,
        0,
        nextBuf,
        nextOffset + GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET
      );
      candBuf = nextBuf;
      candOffset = nextOffset;
    }

    // Commit any opaque coverage hit found on the final wave (budget-exhausted rejections retain unresolved).
    pass.setPipeline(finalize);
    pass.setBindGroup(0, cached.finalizeGroup);
    pass.dispatchWorkgroupsIndirect(candBuf, candOffset);

    // Restore internal indirect bank slots when wave 0 emitted >= 1 alpha candidate (direct 1-thread check avoids indirect+storage aliasing).
    pass.setPipeline(resetIndirect);
    pass.setBindGroup(0, this.resetGroup);
    pass.dispatchWorkgroups(1);

    if (sharedPass === undefined) {
      pass.end();
    }
    return true;
  }
}
