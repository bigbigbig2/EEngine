import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import {
  GI_CORE8_ALPHA_INDIRECT_BYTES,
  GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET,
  GI_CORE8_ALPHA_QUERY_WGSL,
  GI_CORE8_ALPHA_STATE_BYTES,
  GI_CORE8_ALPHA_STEP_WGSL
} from "../../shaders/gi/gi_core8_alpha.js";
import { GI_CWBVH8_WORKGROUP } from "../../shaders/gi/gi_cwbvh8.js";
import { GI_MAX_MASK_CONTINUATION_STEPS } from "../../shaders/gi/gi_mask_continuation.js";
import { GI_SCENE_MATERIAL_BYTES, GI_SCENE_MATERIAL_WORKGROUP } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

type Pipelines = readonly [trace: GPUComputePipeline, step: GPUComputePipeline];
const pipelinesByDevice = new WeakMap<GPUDevice, Promise<Pipelines>>();

/** Sparse optical batches use the same resident geometry and material set as the caller.
 * The input remains immutable through all waves. A rejected layer advances the cursor,
 * while budget exhaustion preserves the unresolved result in the caller's state buffer. */
export class GiCore8AlphaTrace extends GiGpuOwner {
  private readonly hits: GPUBuffer;
  private readonly coverage: GPUBuffer;
  private readonly indirect: readonly [GPUBuffer, GPUBuffer];
  private readonly resetIndirect: GPUBuffer;
  private readonly directLimit: GPUBuffer;

  private constructor(device: GPUDevice, private readonly pipelines: Pipelines, readonly capacity: number,
    accounting?: ResourceAccounting) {
    super(device, "Core8 alpha trace", capacity * (GI_SCENE_HIT_BYTES + GI_SCENE_MATERIAL_BYTES) +
      3 * GI_CORE8_ALPHA_INDIRECT_BYTES + 16, accounting);
    try {
      this.hits = this.allocate("candidate hits", capacity * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE);
      this.coverage = this.allocate("coverage", capacity * GI_SCENE_MATERIAL_BYTES, GPUBufferUsage.STORAGE);
      const indirectUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST;
      this.indirect = [
        this.allocate("continuation A", GI_CORE8_ALPHA_INDIRECT_BYTES, indirectUsage),
        this.allocate("continuation B", GI_CORE8_ALPHA_INDIRECT_BYTES, indirectUsage),
      ];
      this.resetIndirect = this.allocate("empty continuation", GI_CORE8_ALPHA_INDIRECT_BYTES,
        GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
      this.directLimit = this.allocate("direct batch limit", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(this.resetIndirect, 0, new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]));
      device.queue.writeBuffer(this.directLimit, 0, new Uint32Array([0, 0, 0, capacity]));
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(device: GPUDevice, capacity: number, accounting?: ResourceAccounting): Promise<GiCore8AlphaTrace> {
    if (!Number.isSafeInteger(capacity) || capacity < 1 ||
        capacity * GI_SCENE_HIT_BYTES > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) ||
        Math.ceil(capacity / Math.min(GI_CWBVH8_WORKGROUP, GI_SCENE_MATERIAL_WORKGROUP)) >
          device.limits.maxComputeWorkgroupsPerDimension) {
      throw new RangeError("Core8 alpha batch exceeds its device capacity");
    }
    let pending = pipelinesByDevice.get(device);
    if (pending === undefined) {
      const queue = PipelineCompilationQueue.forDevice(device);
      const compile = (label: string, code: string, entryPoint: string) =>
        queue.run(() => device.createComputePipelineAsync({
          label, layout: "auto", compute: { module: device.createShaderModule({ label, code }), entryPoint },
        }), label);
      pending = Promise.all([
        compile("Core8 alpha candidate", GI_CORE8_ALPHA_QUERY_WGSL, "core8_alpha_query"),
        compile("Core8 alpha continuation", GI_CORE8_ALPHA_STEP_WGSL, "core8_alpha_step"),
      ]);
      pipelinesByDevice.set(device, pending);
      void pending.catch(() => pipelinesByDevice.delete(device));
    }
    return new GiCore8AlphaTrace(device, await pending, capacity, accounting);
  }

  /** Writes a compact query result in each state record. The caller owns admission
   * and keeps its geometry and Native material generations frozen until submission.
   * A GPU producer may supply immutable first-wave args. The first vec4u contains
   * the 64-wide dispatch and logical ray count; the second holds the 32-wide material dispatch. */
  encode(command: GPUCommandContext, query: GiSceneQuery, materials: GiSceneMaterials,
    rays: GPUBuffer, state: GPUBuffer, count: number, firstDispatch?: GPUBuffer,
    feedback?: GPUBuffer, shadow?: Parameters<GiSceneQuery["encodeInlineCore8ShadowGroup"]>[2]): boolean {
    if (count === 0) return true;
    if (!Number.isSafeInteger(count) || count < 0 || count > this.capacity || count > materials.capacity ||
        rays.size < count * GI_SCENE_RAY_BYTES || state.size < count * GI_CORE8_ALPHA_STATE_BYTES ||
        (firstDispatch !== undefined && (firstDispatch.size < GI_CORE8_ALPHA_INDIRECT_BYTES ||
          (firstDispatch.usage & (GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT)) !==
            (GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT)))) {
      throw new RangeError("Core8 alpha batch exceeds its admitted buffers");
    }
    const [trace, step] = this.pipelines;
    const core = query.encodeInlineCore8ShadowGroup(command, trace.getBindGroupLayout(1),
      shadow !== undefined ? { ...shadow, smoothNormals: shadow.smoothNormals ?? false } : { smoothNormals: false });
    if (core === null) return false;
    this.observe(command);
    const resource = (buffer: GPUBuffer, stride: number) => ({ buffer, size: count * stride });
    const rayRange = resource(rays, GI_SCENE_RAY_BYTES);
    const hitRange = resource(this.hits, GI_SCENE_HIT_BYTES);
    const stateRange = resource(state, GI_CORE8_ALPHA_STATE_BYTES);
    const coverageRange = resource(this.coverage, GI_SCENE_MATERIAL_BYTES);
    const group = (pipeline: GPUComputePipeline, resources: readonly GPUBufferBinding[]) => this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0), entries: resources.map((resource, binding) => ({ binding, resource })),
    });
    const traceGroup = group(trace, [rayRange, hitRange, stateRange, coverageRange,
      { buffer: firstDispatch ?? this.directLimit, size: 16 }]);
    const stepGroups = this.indirect.map(buffer => group(step, [hitRange, coverageRange, stateRange, { buffer }]));
    const groups = Math.ceil(count / GI_CWBVH8_WORKGROUP);
    command.clearBuffer(state, 0, stateRange.size);
    let active = firstDispatch;
    for (let wave = 0; wave <= GI_MAX_MASK_CONTINUATION_STEPS; wave++) {
      const next = wave % 2;
      command.copyBufferToBuffer(this.resetIndirect, 0, this.indirect[next]!, 0, GI_CORE8_ALPHA_INDIRECT_BYTES);
      const queryPass = command.gpu_encoder.beginComputePass({ label: "Core8 alpha candidate and attributes" });
      queryPass.setPipeline(trace);
      queryPass.setBindGroup(0, traceGroup);
      queryPass.setBindGroup(1, core);
      if (active === undefined) queryPass.dispatchWorkgroups(groups);
      else queryPass.dispatchWorkgroupsIndirect(active, 0);
      query.encodeHitAttributes(command, rays, this.hits, count, queryPass, 0, 0, active);
      queryPass.end();
      materials.encode(command, this.hits, this.coverage, true, feedback, count,
        undefined, active, GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET);
      const stepPass = command.gpu_encoder.beginComputePass({ label: "Core8 alpha continuation" });
      stepPass.setPipeline(step);
      stepPass.setBindGroup(0, stepGroups[next]!);
      if (active === undefined) stepPass.dispatchWorkgroups(groups);
      else stepPass.dispatchWorkgroupsIndirect(active, 0);
      stepPass.end();
      active = this.indirect[next]!;
    }
    return true;
  }
}
