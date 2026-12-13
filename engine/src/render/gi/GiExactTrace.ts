import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  GI_MASK_CONTINUATION_WGSL,
  GI_MASK_CONTINUATION_WORKGROUP,
  GI_MAX_MASK_CONTINUATION_STEPS,
} from "../../shaders/gi/gi_mask_continuation.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

type Pipelines = readonly [
  continueMask: GPUComputePipeline,
  stepMask: GPUComputePipeline,
  resolveMask: GPUComputePipeline,
];
const cache = new WeakMap<GPUDevice, Promise<Pipelines>>();

/**
 * Bounded exact scene query with GPU-driven multi-layer MASK continuation (Card C C4, shared by
 * World cell birth and validation). A batch of `count` rays is traced through the current scene
 * query; when the material set has coverage routes, rejected MASK hits continue up to
 * `GI_MAX_MASK_CONTINUATION_STEPS` layers in lexicographic `(t, instance, primitive)` order
 * (executing 0 GPU workgroups as soon as no rejected MASK rays remain), and any still-unresolved
 * ray becomes `GI_LEAF_UNKNOWN` (`2u`) rather than a false miss.
 */
export class GiExactTrace extends GiGpuOwner {
  private readonly continuation: GPUBuffer;
  private readonly continuedHits: GPUBuffer;
  private readonly coverage: GPUBuffer;
  private readonly continuationReset: GPUBuffer;
  private readonly continuationIndirect: readonly [GPUBuffer, GPUBuffer];

  private constructor(device: GPUDevice, private readonly pipelines: Pipelines, readonly capacity: number,
    accounting?: ResourceAccounting) {
    super(device, "GI/exact trace", capacity * (GI_SCENE_RAY_BYTES + GI_SCENE_HIT_BYTES + GI_SCENE_MATERIAL_BYTES) + 1024, accounting);
    try {
      const storage = GPUBufferUsage.STORAGE;
      const indirectUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST;
      this.continuation = this.allocate("MASK continuation rays", capacity * GI_SCENE_RAY_BYTES, storage);
      this.continuedHits = this.allocate("MASK continuation hits", capacity * GI_SCENE_HIT_BYTES, storage);
      this.coverage = this.allocate("MASK coverage", capacity * GI_SCENE_MATERIAL_BYTES, storage | GPUBufferUsage.COPY_DST);
      this.continuationReset = this.allocate("MASK continuation reset", 32, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
      // Two distinct GPUBuffer objects for ping-pong indirect dispatch: WebGPU validates Indirect vs Storage(read-write)
      // synchronization scopes per whole GPUBuffer object rather than per subrange offset.
      this.continuationIndirect = [
        this.allocate("MASK continuation indirect A", 32, indirectUsage),
        this.allocate("MASK continuation indirect B", 32, indirectUsage),
      ];
      device.queue.writeBuffer(this.continuationReset, 0, new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]));
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static prewarm(
    device: GPUDevice,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    return GiExactTrace.compilePipelines(device, priority).then(() => undefined);
  }

  private static compilePipelines(
    device: GPUDevice,
    priority = PipelineCompilationPriority.Normal
  ): Promise<Pipelines> {
    let pending = cache.get(device);
    if (pending === undefined) {
      const module = device.createShaderModule({ label: "GI MASK continuation", code: GI_MASK_CONTINUATION_WGSL });
      const compile = PipelineCompilationQueue.forDevice(device);
      const run = (entryPoint: string) => compile.run(() => device.createComputePipelineAsync({
        label: entryPoint, layout: "auto", compute: { module, entryPoint } }), `GI/exact trace ${entryPoint}`, priority);
      pending = Promise.all([run("gi_continue_mask"), run("gi_step_mask"), run("gi_resolve_mask")]);
      cache.set(device, pending);
      void pending.catch(() => { cache.delete(device); });
    }
    return pending;
  }

  static async create(device: GPUDevice, capacity: number, accounting?: ResourceAccounting): Promise<GiExactTrace> {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("GI exact trace capacity must be a positive integer");
    }
    return new GiExactTrace(device, await GiExactTrace.compilePipelines(device), capacity, accounting);
  }

  /** Traces `count` rays of `rays` into `hits` (both indexed from 0). */
  trace(command: GPUCommandContext, query: GiSceneQuery, materials: GiSceneMaterials, rays: GPUBuffer, hits: GPUBuffer,
    count: number, timings?: (stage: string) => GPUComputePassTimestampWrites | undefined, stage = "exact",
    indirectDispatch?: GPUBuffer, indirectOffset = 0, uncachedQueryIndirectOffset = indirectOffset): void {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.capacity ||
      rays.size < count * GI_SCENE_RAY_BYTES || hits.size < count * GI_SCENE_HIT_BYTES) {
      throw new RangeError("GI exact batch exceeds its admitted ray and continuation capacity");
    }
    if (count === 0) {
      return;
    }
    this.observe(command);
    query.encode(command, rays, hits, count, 0, 0, timings?.(`${stage} query`), indirectDispatch, indirectOffset, uncachedQueryIndirectOffset);
    const coverageBytes = count * GI_SCENE_MATERIAL_BYTES;
    const rayBytes = count * GI_SCENE_RAY_BYTES;
    const hitBytes = count * GI_SCENE_HIT_BYTES;
    if (!materials.hasCoverage) {
      // Anchor A3: if no coverage routes were compiled yet an AlphaTested instance was struck,
      // convert that unresolved MASK hit to GI_LEAF_UNKNOWN (2u) instead of leaving solid GI_LEAF_HIT.
      command.clearBuffer(this.coverage, 0, coverageBytes);
      command.copyBufferToBuffer(this.continuationReset, 0, this.continuationIndirect[0], 0, 32);
      this.pass(
        command,
        0,
        count,
        [
          [0, rays, 0, rayBytes],
          [1, hits, 0, hitBytes],
          [2, this.coverage, 0, coverageBytes],
          [3, this.continuation, 0, rayBytes],
          [5, this.continuationIndirect[0], 0, 32],
        ],
        timings?.(`${stage} mask`),
        indirectDispatch,
        indirectOffset
      );
      return;
    }
    command.clearBuffer(this.coverage, 0, coverageBytes);
    materials.encode(command, hits, this.coverage, true, undefined, count, timings?.(`${stage} coverage`), indirectDispatch, indirectOffset);
    command.copyBufferToBuffer(this.continuationReset, 0, this.continuationIndirect[0], 0, 32);
    this.pass(command, 0, count, [[0, rays, 0, rayBytes], [1, hits, 0, hitBytes], [2, this.coverage, 0, coverageBytes],
      [3, this.continuation, 0, rayBytes], [5, this.continuationIndirect[0], 0, 32]], timings?.(`${stage} mask`), indirectDispatch, indirectOffset);

    let activeSlot = 0 as 0 | 1;
    for (let step = 0; step < GI_MAX_MASK_CONTINUATION_STEPS; step++) {
      const isLast = step === GI_MAX_MASK_CONTINUATION_STEPS - 1;
      const stepTag = step === 0 ? "" : ` ${step + 1}`;
      const activeIndirect = this.continuationIndirect[activeSlot];
      query.encode(
        command,
        this.continuation,
        this.continuedHits,
        count,
        0,
        0,
        timings?.(`${stage} continuation${stepTag}`),
        activeIndirect,
        0,
        16
      );
      command.clearBuffer(this.coverage, 0, coverageBytes);
      materials.encode(
        command,
        this.continuedHits,
        this.coverage,
        true,
        undefined,
        count,
        timings?.(`${stage} second coverage${stepTag}`),
        activeIndirect,
        0
      );
      if (!isLast) {
        const nextSlot = (1 - activeSlot) as 0 | 1;
        const nextIndirect = this.continuationIndirect[nextSlot];
        command.copyBufferToBuffer(this.continuationReset, 0, nextIndirect, 0, 32);
        this.pass(
          command,
          1,
          count,
          [
            [0, rays, 0, rayBytes],
            [1, hits, 0, hitBytes],
            [2, this.coverage, 0, coverageBytes],
            [3, this.continuation, 0, rayBytes],
            [4, this.continuedHits, 0, hitBytes],
            [5, nextIndirect, 0, 32],
          ],
          timings?.(`${stage} mask step${stepTag}`),
          activeIndirect,
          0
        );
        activeSlot = nextSlot;
      } else {
        this.pass(
          command,
          2,
          count,
          [
            [1, hits, 0, hitBytes],
            [2, this.coverage, 0, coverageBytes],
            [3, this.continuation, 0, rayBytes],
            [4, this.continuedHits, 0, hitBytes],
          ],
          timings?.(`${stage} mask`),
          activeIndirect,
          0
        );
      }
    }
  }

  private pass(command: GPUCommandContext, stage: 0 | 1 | 2, count: number,
    buffers: readonly (readonly [number, GPUBuffer, number, number])[], timestampWrites?: GPUComputePassTimestampWrites,
    indirectDispatch?: GPUBuffer, indirectOffset = 0): void {
    const pipeline = this.pipelines[stage];
    const label = stage === 0 ? "GI continue MASK" : stage === 1 ? "GI step MASK" : "GI resolve MASK";
    const pass = timestampWrites === undefined
      ? command.beginComputePass({ label }, 323)
      : command.gpu_encoder.beginComputePass({ label, timestampWrites });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries:
      buffers.map(([binding, buffer, offset, size]) => ({ binding, resource: { buffer, offset, size } })) }));
    if (indirectDispatch !== undefined) {
      pass.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
    } else {
      pass.dispatchWorkgroups(Math.ceil(count / GI_MASK_CONTINUATION_WORKGROUP));
    }
    pass.end();
  }
}
