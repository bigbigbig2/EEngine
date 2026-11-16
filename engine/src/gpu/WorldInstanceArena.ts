import { WORLD_INSTANCE_UPLOAD_WGSL } from "../shaders/world_instance_upload.js";
import { WORLD_INSTANCE_SNAPSHOT_WGSL } from "../shaders/world_instance_snapshot.js";
import { worldInstanceLayout, WORLD_INSTANCE_STRIDE } from "./WorldInstanceAbi.js";
import { WORLD_INSTANCE_DERIVE_WGSL } from "../shaders/world_instance_derive.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GpuSceneCommand } from "./GpuScene.js";

/** GPU object metadata only. No copied instance table and no lifetime ownership transfer. */
const worlds = new WeakMap<GPUBuffer, ReturnType<typeof worldInstanceLayout>>();
const views = new WeakMap<GPUBuffer, GPUBuffer>();
export function registerWorldInstanceArena(buffer: GPUBuffer, capacity: number): void {
  worlds.set(buffer, worldInstanceLayout(capacity));
}
export function worldInstanceArenaLayout(buffer: GPUBuffer) {
  const layout = worlds.get(buffer);
  if (!layout) {
    throw new Error("Instance resource is not a World facts arena");
  }
  return layout;
}
export function registerViewInstanceWorld(view: GPUBuffer, world: GPUBuffer): void {
  views.set(view, world);
}
export function viewInstanceWorld(view: GPUBuffer): GPUBuffer {
  const world = views.get(view);
  if (!world) {
    throw new Error("View instance set is missing its immutable World witness");
  }
  return world;
}
export function viewInstanceWorldEntry(
  view: GPUBuffer,
  binding = 30
): { binding: number; resource: GPUBufferBinding } {
  return { binding, resource: { buffer: viewInstanceWorld(view) } };
}
export function worldInstanceLayoutEntry(visibility = GPUShaderStage.COMPUTE): GPUBindGroupLayoutEntry {
  return { binding: 30, visibility, buffer: { type: "read-only-storage" } };
}

/** Prepared once per device; no private submit or readback. */
export class WorldInstanceDerive {
  private readonly pipeline: GPUComputePipeline;
  private readonly upload: GPUComputePipeline;
  private readonly snapshot: GPUComputePipeline;
  constructor(private readonly device: GPUDevice) {
    this.snapshot = device.createComputePipeline({
      label: "World/complete Query snapshot",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: WORLD_INSTANCE_SNAPSHOT_WGSL }),
        entryPoint: "main"
      }
    });
    this.upload = device.createComputePipeline({
      label: "World/transactional row scatter",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: WORLD_INSTANCE_UPLOAD_WGSL }), entryPoint: "main" }
    });
    this.pipeline = device.createComputePipeline({
      label: "World/dirty instance cofactors",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: WORLD_INSTANCE_DERIVE_WGSL }), entryPoint: "main" }
    });
  }
  gather(
    command: GPUCommandContext,
    world: GPUBuffer,
    slots: GPUBuffer,
    target: GPUBuffer,
    count: number
  ): void {
    if (count === 0) {
      return;
    }
    const pass = command.beginComputePass({ label: "World/complete Query snapshot" }, 245);
    pass.setPipeline(this.snapshot);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: this.snapshot.getBindGroupLayout(0),
        entries: [world, slots, target].map((buffer, binding) => ({ binding, resource: { buffer } }))
      })
    );
    const groups = Math.ceil(count / 64);
    const max = this.device.limits.maxComputeWorkgroupsPerDimension;
    pass.dispatchWorkgroups(Math.min(groups, max), Math.ceil(groups / max));
    pass.end();
  }
  scatter(command: GpuSceneCommand, world: GPUBuffer, data: Uint32Array<ArrayBuffer>): void {
    if (data[0] === 0) {
      return;
    }
    const scratch = command.allocateTransientBuffer(
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      data.byteLength
    );
    command.writeBuffer(scratch, 0, data.buffer, 0, data.byteLength);
    const pass = command.beginComputePass({ label: "World/transactional row scatter" }, 245);
    pass.setPipeline(this.upload);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: this.upload.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: scratch } },
          { binding: 1, resource: { buffer: world } }
        ]
      })
    );
    const groups = Math.ceil(data[0]! / 64);
    const max = this.device.limits.maxComputeWorkgroupsPerDimension;
    pass.dispatchWorkgroups(Math.min(groups, max), Math.ceil(groups / max));
    pass.end();
  }
  encode(command: GPUCommandContext, world: GPUBuffer, slots: readonly number[]): void {
    if (slots.length === 0) {
      return;
    }
    const dirty = command.allocateTransientBuffer(
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      (slots.length + 1) * 4
    );
    const words = new Uint32Array(slots.length + 1);
    words[0] = slots.length;
    words.set(slots, 1);
    command.writeBuffer(dirty, 0, words.buffer, 0, words.byteLength);
    const pass = command.beginComputePass({ label: "World/dirty instance cofactors" }, 245);
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: world } },
          { binding: 1, resource: { buffer: dirty } }
        ]
      })
    );
    const groups = Math.ceil(slots.length / 64);
    const max = this.device.limits.maxComputeWorkgroupsPerDimension;
    pass.dispatchWorkgroups(Math.min(groups, max), Math.ceil(groups / max));
    pass.end();
  }
}
