import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { GI_MASK_CONTINUATION_WGSL, GI_MASK_CONTINUATION_WORKGROUP } from "../../shaders/gi/gi_mask_continuation.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

type Pipelines = readonly [continueMask: GPUComputePipeline, resolveMask: GPUComputePipeline];
const cache = new WeakMap<GPUDevice, Promise<Pipelines>>();

/**
 * Bounded exact scene query with one MASK continuation step (shared by every exact GI
 * consumer: World cell birth and validation). A batch of `count` rays is traced through the
 * current scene query; when the material set has coverage routes, MASK hits are evaluated,
 * rejected ones continue once past their primitive and unresolved ones become Unknown. The
 * scratch buffers are owned here and sized once for `capacity` rays.
 */
export class GiExactTrace extends GiGpuOwner {
  private readonly continuation: GPUBuffer;
  private readonly continuedHits: GPUBuffer;
  private readonly coverage: GPUBuffer;
  private readonly continuationReset: GPUBuffer;
  private readonly continuationIndirect: GPUBuffer;

  private constructor(device: GPUDevice, private readonly pipelines: Pipelines, readonly capacity: number,
    accounting?: ResourceAccounting) {
    super(device, "GI/exact trace", capacity * (GI_SCENE_RAY_BYTES + GI_SCENE_HIT_BYTES + GI_SCENE_MATERIAL_BYTES) + 1024, accounting);
    try {
      const storage = GPUBufferUsage.STORAGE;
      this.continuation = this.allocate("MASK continuation rays", capacity * GI_SCENE_RAY_BYTES, storage);
      this.continuedHits = this.allocate("MASK continuation hits", capacity * GI_SCENE_HIT_BYTES, storage);
      this.coverage = this.allocate("MASK coverage", capacity * GI_SCENE_MATERIAL_BYTES, storage | GPUBufferUsage.COPY_DST);
      this.continuationReset = this.allocate("MASK continuation reset", 32, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
      this.continuationIndirect = this.allocate(
        "MASK continuation indirect",
        32,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      );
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
      pending = Promise.all([run("gi_continue_mask"), run("gi_resolve_mask")]);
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
    if (!materials.hasCoverage) {
      return;
    }
    const coverageBytes = count * GI_SCENE_MATERIAL_BYTES;
    const rayBytes = count * GI_SCENE_RAY_BYTES;
    const hitBytes = count * GI_SCENE_HIT_BYTES;
    command.clearBuffer(this.coverage, 0, coverageBytes);
    materials.encode(command, hits, this.coverage, true, undefined, count, timings?.(`${stage} coverage`), indirectDispatch, indirectOffset);
    command.copyBufferToBuffer(this.continuationReset, 0, this.continuationIndirect, 0, 32);
    this.pass(command, 0, count, [[0, rays, rayBytes], [1, hits, hitBytes], [2, this.coverage, coverageBytes],
      [3, this.continuation, rayBytes], [5, this.continuationIndirect, 32]], timings?.(`${stage} mask`), indirectDispatch, indirectOffset);
    // GPU-driven skip: when zero rays hit a rejected MASK cutout, continuationIndirect holds
    // (0, 1, 1) so the continuation trace, second coverage, and resolve execute 0 workgroups.
    query.encode(command, this.continuation, this.continuedHits, count, 0, 0, timings?.(`${stage} continuation`),
      this.continuationIndirect, 0, 16);
    command.clearBuffer(this.coverage, 0, coverageBytes);
    materials.encode(command, this.continuedHits, this.coverage, true, undefined, count, timings?.(`${stage} second coverage`), this.continuationIndirect, 0);
    this.pass(command, 1, count, [[1, hits, hitBytes], [2, this.coverage, coverageBytes], [3, this.continuation, rayBytes],
      [4, this.continuedHits, hitBytes]], timings?.(`${stage} mask`), this.continuationIndirect, 0);
  }

  private pass(command: GPUCommandContext, stage: 0 | 1, count: number,
    buffers: readonly (readonly [number, GPUBuffer, number])[], timestampWrites?: GPUComputePassTimestampWrites,
    indirectDispatch?: GPUBuffer, indirectOffset = 0): void {
    const pipeline = this.pipelines[stage];
    const label = stage === 0 ? "GI continue MASK" : "GI resolve MASK";
    const pass = timestampWrites === undefined
      ? command.beginComputePass({ label }, 323)
      : command.gpu_encoder.beginComputePass({ label, timestampWrites });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries:
      buffers.map(([binding, buffer, size]) => ({ binding, resource: { buffer, size } })) }));
    if (indirectDispatch !== undefined) {
      pass.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
    } else {
      pass.dispatchWorkgroups(Math.ceil(count / GI_MASK_CONTINUATION_WORKGROUP));
    }
    pass.end();
  }
}
