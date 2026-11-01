import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { scgiSupportOccupancyWgsl } from "../../shaders/scgi_support.js";
import type { ScgiAllocationPlan } from "./ScgiCapacity.js";
import type { ScgiFrameTransaction } from "./ScgiRuntime.js";

/** Derived cell occupancy only. Buffer/lifetime belongs to runtime scratch;
 * rebuild after topology mutation, before every corresponding read phase. */
export class ScgiSupport {
  private readonly groups = new WeakMap<GPUBuffer, WeakMap<GPUBuffer, GPUBindGroup>>();
  private constructor(
    readonly plan: ScgiAllocationPlan,
    private readonly pipeline: GPUComputePipeline
  ) {}

  forPlan(plan: ScgiAllocationPlan): ScgiSupport {
    if (
      plan.cells !== this.plan.cells ||
      plan.profile.patches !== this.plan.profile.patches ||
      JSON.stringify(plan.world.ranges) !== JSON.stringify(this.plan.world.ranges)
    ) {
      throw new Error("SCGI support program layout mismatch");
    }
    return new ScgiSupport(plan, this.pipeline);
  }

  static async create(device: GPUDevice, plan: ScgiAllocationPlan): Promise<ScgiSupport> {
    if (
      device.limits.maxStorageBuffersPerShaderStage < 2 ||
      Math.ceil(plan.cells / (16 * 64)) > device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("Complete SCGI support cells exceed negotiated capacity");
    }
    const pipeline = await PipelineCompilationQueue.forDevice(device).run(() =>
      device.createComputePipelineAsync({
        label: "SCGI/support occupancy",
        layout: "auto",
        compute: {
          module: device.createShaderModule({ code: scgiSupportOccupancyWgsl(plan) }),
          entryPoint: "main"
        }
      })
    );
    return new ScgiSupport(plan, pipeline);
  }

  encode(transaction: ScgiFrameTransaction): void {
    const { command, publication } = transaction;
    if (transaction.state !== "encoded" || transaction.workset.plan !== this.plan) {
      throw new Error("SCGI support requires its live complete topology transaction");
    }
    const world = publication.world.buffer,
      occupancy = publication.supportOccupancy.buffer;
    let byOccupancy = this.groups.get(world);
    if (byOccupancy === undefined) {
      byOccupancy = new WeakMap();
      this.groups.set(world, byOccupancy);
    }
    let group = byOccupancy.get(occupancy);
    if (group === undefined) {
      group = command.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: world } },
          { binding: 1, resource: { buffer: occupancy, size: this.plan.support.ranges.occupancy!.bytes } }
        ]
      });
      byOccupancy.set(occupancy, group);
    }
    const pass = beginNativeComputePass(command, 226, { label: "SCGI/support occupancy" });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(this.plan.cells / (16 * 64)));
    pass.end();
  }
}
