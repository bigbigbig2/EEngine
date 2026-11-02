import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ScgiAllocationPlan } from "./ScgiCapacity.js";
import { scgiInfluenceWgsl } from "../../shaders/scgi_influence.js";

import { scgiInfluenceLayout } from "./ScgiInfluenceLayout.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { ScgiFrameTransaction } from "./ScgiRuntime.js";

/** The allocation owner negotiates the complete list before any GPU resource. */
export function planScgiInfluence(source: ScgiAllocationPlan) {
  return Object.freeze({ ...scgiInfluenceLayout(source.profile), source, arena: source.support });
}

export type ScgiInfluencePlan = ReturnType<typeof planScgiInfluence>;

export class ScgiSupport {
  private readonly groups = new WeakMap<GPUBuffer, WeakMap<GPUBuffer, GPUBindGroup>>();

  private constructor(
    readonly plan: ScgiInfluencePlan,
    private readonly device: GPUDevice,
    private readonly layout: GPUBindGroupLayout,
    private readonly pipelines: Readonly<Record<"count" | "offsets" | "scatter", GPUComputePipeline>>
  ) {}

  forPlan(source: ScgiAllocationPlan): ScgiSupport {
    if (JSON.stringify(source) !== JSON.stringify(this.plan.source)) {
      throw new Error("SCGI influence program layout mismatch");
    }
    return new ScgiSupport(planScgiInfluence(source), this.device, this.layout, this.pipelines);
  }

  static async create(device: GPUDevice, source: ScgiAllocationPlan): Promise<ScgiSupport> {
    const plan = planScgiInfluence(source);
    if (
      device.limits.maxStorageBuffersPerShaderStage < 2 ||
      device.limits.maxComputeInvocationsPerWorkgroup < 64 ||
      device.limits.maxComputeWorkgroupSizeX < 64 ||
      Math.ceil(Math.max(plan.cells * plan.tiers, plan.source.profile.patches) / 64) >
        device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("SCGI complete influence domain exceeds negotiated limits");
    }
    const layout = device.createBindGroupLayout({
      label: "SCGI/influence owners",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const module = device.createShaderModule({
      label: "SCGI/influence count-offset-scatter",
      code: scgiInfluenceWgsl(plan)
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const pipelines = {} as Record<"count" | "offsets" | "scatter", GPUComputePipeline>;
    for (const entryPoint of ["count", "offsets", "scatter"] as const) {
      pipelines[entryPoint] = await PipelineCompilationQueue.forDevice(device).run(() =>
        device.createComputePipelineAsync({
          label: `SCGI/influence/${entryPoint}`,
          layout: pipelineLayout,
          compute: { module, entryPoint }
        })
      );
    }
    return new ScgiSupport(plan, device, layout, pipelines);
  }

  /** The caller owns buffer/fence/reset. Every live patch is counted and
   * scattered in full; creation proves <=27K/125K entries, never a clamped list. */
  encode(transaction: ScgiFrameTransaction): void {
    if (transaction.state !== "encoded" || transaction.workset.plan !== this.plan.source) {
      throw new Error("SCGI influence requires the live complete topology transaction");
    }
    const { command, publication } = transaction;
    const world = publication.world.buffer;
    const output = publication.supportIndex.buffer;
    if (command.device !== this.device || output.size < this.plan.arena.bytes) {
      throw new Error("SCGI influence owner/domain mismatch");
    }
    let outputs = this.groups.get(world);
    if (!outputs) {
      outputs = new WeakMap();
      this.groups.set(world, outputs);
    }
    let group = outputs.get(output);
    if (!group) {
      group = this.device.createBindGroup({
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: world } },
          { binding: 1, resource: { buffer: output, size: this.plan.arena.bytes } }
        ]
      });
      outputs.set(output, group);
    }
    command.clearBuffer(output, 0, this.plan.arena.ranges.narrow!.offset);
    for (const entry of ["count", "offsets", "scatter"] as const) {
      const pass = beginNativeComputePass(command, 226, { label: `SCGI/influence/${entry}` });
      pass.setPipeline(this.pipelines[entry]);
      pass.setBindGroup(0, group);
      const work = entry === "offsets" ? this.plan.cells * this.plan.tiers : this.plan.source.profile.patches;
      pass.dispatchWorkgroups(Math.ceil(work / 64));
      pass.end();
    }
  }
}
