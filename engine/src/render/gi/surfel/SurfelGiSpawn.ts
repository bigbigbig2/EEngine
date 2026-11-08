import { PipelineCompilationQueue } from "../../../gpu/PipelineCompilationQueue.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import { surfelLifecycleWgsl } from "../../../shaders/surfel_lifecycle.js";
import type { SurfelGiPool } from "./SurfelGiPool.js";

const entries = [
  "surfel_initialize",
  "surfel_prepare",
  "surfel_age",
  "surfel_allocate",
  "surfel_args"
] as const;

/** Lifecycle encoding over GPU active counts. Candidate preparation and parent
 * snapshots must finish before age, and the old grid stays alive through age. */
export class SurfelGiSpawn {
  private initialized = false;
  private readonly groups = new Map<GPUBuffer, Map<GPUBuffer, GPUBindGroup>>();

  private constructor(
    private readonly pool: SurfelGiPool,
    private readonly oldGrid: GPUBuffer,
    readonly frame: GPUBuffer,
    private readonly layout: GPUBindGroupLayout,
    private readonly pipelines: Readonly<Record<(typeof entries)[number], GPUComputePipeline>>
  ) {
    pool.account(frame, "resident");
  }

  static async create(pool: SurfelGiPool, oldGrid: GPUBuffer, cascades: number): Promise<SurfelGiSpawn> {
    const device = pool.device;
    const first = device.createBindGroupLayout({ entries: [] });
    const layout = device.createBindGroupLayout({
      entries: [0, 1, 2, 3, 4, 5].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: {
          type:
            binding === 3
              ? ("uniform" as const)
              : binding === 0 || binding === 2
                ? ("storage" as const)
                : ("read-only-storage" as const)
        }
      }))
    });
    const module = device.createShaderModule({
      label: "SurfelGI/donor lifecycle",
      code: surfelLifecycleWgsl(pool.layout, cascades)
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [first, layout] });
    const pipelines = {} as Record<(typeof entries)[number], GPUComputePipeline>;
    for (const entryPoint of entries) {
      pipelines[entryPoint] = await PipelineCompilationQueue.forDevice(device).run(() => device.createComputePipelineAsync({
        label: `SurfelGI/${entryPoint}`,
        layout: pipelineLayout,
        compute: { module, entryPoint }
      }));
    }
    const frame = device.createBuffer({
      label: "SurfelGI/lifecycle frame",
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    return new SurfelGiSpawn(pool, oldGrid, frame, layout, pipelines);
  }

  private group(candidates: GPUBuffer, identity: GPUBuffer): GPUBindGroup {
    let byIdentity = this.groups.get(candidates);
    if (byIdentity === undefined) {
      byIdentity = new Map();
      this.groups.set(candidates, byIdentity);
    }
    let group = byIdentity.get(identity);
    if (group === undefined) {
      // Screen resize and instance-table growth replace these tuples. Commands
      // retain their encoded groups; this CPU cache must not retain every size.
      if (this.groups.size >= 4 || byIdentity.size >= 4) {
        this.groups.clear();
        byIdentity = new Map();
        this.groups.set(candidates, byIdentity);
      }
      group = this.pool.device.createBindGroup({
        layout: this.layout,
        entries: [this.pool.buffer, this.oldGrid, this.pool.control, this.frame, candidates, identity].map(
          (buffer, binding) => ({ binding, resource: { buffer } })
        )
      });
      byIdentity.set(identity, group);
    }
    return group;
  }

  prepare(
    command: GPUCommandContext,
    candidates: GPUBuffer,
    identity: GPUBuffer,
    camera: readonly [number, number, number],
    previousOrigin: readonly [number, number, number],
    frame: number,
    previousParity: 0 | 1,
    parity: 0 | 1,
    candidateCount: number,
    instanceCount: number
  ): void {
    const bytes = new ArrayBuffer(64),
      floats = new Float32Array(bytes),
      words = new Uint32Array(bytes);
    floats.set(camera, 0);
    floats.set(previousOrigin, 4);
    words.set([0, previousParity, parity, frame, candidateCount, instanceCount, 0, 0], 8);
    command.uploadRegions([{ destination: this.frame, destinationOffset: 0, bytes: new Uint8Array(bytes) }]);
    const group = this.group(candidates, identity);
    if (!this.initialized) {
      const pass = beginNativeComputePass(command, 228, { label: "SurfelGI/pool initialization" });
      pass.setPipeline(this.pipelines.surfel_initialize);
      pass.setBindGroup(1, group);
      pass.dispatchWorkgroups(Math.ceil(this.pool.layout.capacity / 64));
      pass.end();
      command.uploadRegions([
        {
          destination: this.pool.indirect,
          destinationOffset: 0,
          bytes: new Uint8Array(new Uint32Array([1, 1, 1, 0]).buffer)
        }
      ]);
      // Initialization was only recorded. Abort must make a retry initialize.
      this.initialized = true;
      command.observeSubmission({
        submitted: () => {},
        aborted: () => {
          this.initialized = false;
        },
        failed: () => {
          this.initialized = false;
        }
      });
    }
    const pass = beginNativeComputePass(command, 229, { label: "SurfelGI/prepare lifecycle" });
    pass.setPipeline(this.pipelines.surfel_prepare);
    pass.setBindGroup(1, group);
    pass.dispatchWorkgroupsIndirect(this.pool.indirect, 0);
    pass.end();
  }

  allocate(
    command: GPUCommandContext,
    candidates: GPUBuffer,
    identity: GPUBuffer,
    candidateCount: number
  ): void {
    const group = this.group(candidates, identity);
    const pipelines = [this.pipelines.surfel_age, this.pipelines.surfel_allocate, this.pipelines.surfel_args];
    for (let i = 0; i < pipelines.length; i++) {
      const pass = beginNativeComputePass(command, 231 + i, { label: `SurfelGI/${entries[i + 2]}` });
      pass.setBindGroup(1, group);
      pass.setPipeline(pipelines[i]!);
      if (i === 0) pass.dispatchWorkgroupsIndirect(this.pool.indirect, 0);
      else pass.dispatchWorkgroups(i === 1 ? Math.max(1, Math.ceil(candidateCount / 64)) : 1);
      pass.end();
    }
    command.copyBufferToBuffer(this.pool.control, 64, this.pool.indirect, 0, 16);
    command.copyBufferToBuffer(this.pool.control, 48, this.pool.indirect, 16, 16);
  }

  destroy(): void {
    this.groups.clear();
    this.pool.release(this.frame);
  }
}
