import { PipelineCompilationQueue } from "../../../gpu/PipelineCompilationQueue.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../../gpu/GpuInstanceAbi.js";
import type { GpuSceneQueryBindings } from "../../../gpu/GpuScene.js";
import type { ResourceAccounting, ResourceHandle } from "../../../gpu/ResourceAccounting.js";

/** Exact physical instance lineage and transform-change serial. The affine is
 * compared word-for-word, not hashed; identity remains a lifecycle-only input. */
export class SurfelGiLifecycle {
  readonly buffer: GPUBuffer;
  private readonly previous: GPUBuffer;
  private readonly pipeline: GPUComputePipeline;
  private readonly groups: {
    source: GPUBuffer;
    identity: GPUBuffer;
    material: GPUBuffer;
    group: GPUBindGroup;
  }[] = [];
  private lastCommand: GPUCommandContext | null = null;
  private readonly handles: ResourceHandle[] = [];
  private destroyed = false;
  private constructor(
    readonly device: GPUDevice,
    readonly capacity: number,
    pipeline: GPUComputePipeline,
    private readonly accounting?: ResourceAccounting
  ) {
    this.pipeline = pipeline;
    const allocated: GPUBuffer[] = [];
    try {
      this.buffer = device.createBuffer({
        label: "SurfelGI/current instance lifecycle",
        size: Math.max(48, capacity * 48),
        usage: GPUBufferUsage.STORAGE
      });
      allocated.push(this.buffer);
      this.previous = device.createBuffer({
        label: "SurfelGI/exact previous instance affine",
        size: Math.max(64, capacity * 64),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      allocated.push(this.previous);
      if (accounting !== undefined)
        for (const buffer of [this.buffer, this.previous]) {
          this.handles.push(
            accounting.created(
              {
                kind: "buffer",
                category: "history",
                owner: "SurfelGI/Lifecycle",
                label: buffer.label,
                bytes: buffer.size
              },
              buffer
            )
          );
        }
    } catch (error) {
      for (const buffer of allocated) buffer.destroy();
      for (const handle of this.handles) accounting!.destroyed(handle);
      throw error;
    }
  }

  inherit(command: GPUCommandContext, previous: SurfelGiLifecycle): void {
    if (this.lastCommand !== null || previous.capacity > this.capacity || previous.device !== this.device) {
      throw new Error("Lifecycle growth requires an unused same-device larger publication");
    }
    command.copyBufferToBuffer(previous.previous, 0, this.previous, 0, previous.previous.size);
  }

  static async create(
    device: GPUDevice,
    capacity: number,
    accounting?: ResourceAccounting
  ): Promise<SurfelGiLifecycle> {
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      capacity * 64 > device.limits.maxStorageBufferBindingSize
    ) {
      throw new RangeError("Surfel GI complete instance lifecycle exceeds limits");
    }
    const module = device.createShaderModule({
      label: "SurfelGI/instance lifecycle",
      code: /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
@group(0) @binding(0) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(1) var<storage, read> identities: array<vec4u>;
@group(0) @binding(2) var<storage, read> materials: array<u32>;
@group(0) @binding(3) var<storage, read_write> current: array<u32>;
@group(0) @binding(4) var<storage, read_write> previous: array<vec4u>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${capacity}u) {
    return;
  }
  let at = id.x * 12u;
  if (id.x >= arrayLength(&source) || id.x >= arrayLength(&identities)) {
    for (var i = 0u; i < 12u; i++) {
      current[at + i] = 0u;
    }
    return;
  }
  let instance = source[id.x];
  let lineage = identities[id.x];
  let affine =
      array<vec4u, 3>(bitcast<vec4u>(instance.current_affine_0), bitcast<vec4u>(instance.current_affine_1),
                      bitcast<vec4u>(instance.current_affine_2));
  var revision = previous[id.x * 4u + 3u].x;
  var changed = revision == 0u;
  for (var i = 0u; i < 3u; i++) {
    if (any(previous[id.x * 4u + i] != affine[i])) {
      changed = true;
    }
  }
  if (changed) {
    revision++;
  }
  for (var i = 0u; i < 3u; i++) {
    previous[id.x * 4u + i] = affine[i];
  }
  previous[id.x * 4u + 3u] = vec4u(revision, 0u, 0u, 0u);
  var material_revision = 0u;
  if (instance.material_handle < materials[1]) {
    material_revision = materials[materials[0] + instance.material_handle * 8u + 5u];
  }
  current[at] = lineage.x;
  current[at + 1u] = lineage.w;
  current[at + 2u] = lineage.z;
  current[at + 3u] = lineage.y;
  current[at + 4u] = instance.product_table_slot;
  current[at + 5u] = eengine_instance_geometry_generation(instance);
  current[at + 6u] = instance.geometry_record_index;
  current[at + 7u] = instance.material_handle;
  current[at + 8u] = revision;
  current[at + 9u] = material_revision;
  current[at + 10u] = 0u;
  current[at + 11u] = id.x;
  if (!eengine_instance_active(instance) || revision == 0u || instance.dynamic_revision != 0u ||
      material_revision == 0u) {
    // Set index zero is legal. Its nonzero lifetime generation is the marker.
    current[at + 1u] = 0u;
  }
}
`
    });
    const pipeline = await PipelineCompilationQueue.forDevice(device).run(() => device.createComputePipelineAsync({
      label: "SurfelGI/instance lifecycle",
      layout: "auto",
      compute: { module, entryPoint: "main" }
    }));
    return new SurfelGiLifecycle(device, capacity, pipeline, accounting);
  }

  encode(command: GPUCommandContext, source: GpuSceneQueryBindings, material: GPUBuffer): void {
    if (this.lastCommand === command) return;
    this.lastCommand = command;
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        if (this.lastCommand === command) this.lastCommand = null;
      },
      failed: () => {
        if (this.lastCommand === command) this.lastCommand = null;
      }
    });
    let binding = this.groups.find(
      (value) =>
        value.source === source.instances &&
        value.identity === source.identities &&
        value.material === material
    );
    if (binding === undefined) {
      const group = this.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [source.instances, source.identities, material, this.buffer, this.previous].map(
          (buffer, binding) => ({ binding, resource: { buffer } })
        )
      });
      binding = { source: source.instances, identity: source.identities, material, group };
      if (this.groups.length === 4) this.groups.shift();
      this.groups.push(binding);
    }
    const pass = beginNativeComputePass(command, 243, { label: "SurfelGI/current lifecycle" });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, binding.group);
    pass.dispatchWorkgroups(Math.ceil(this.capacity / 64));
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.buffer.destroy();
    this.previous.destroy();
    this.groups.length = 0;
    for (const handle of this.handles) this.accounting!.destroyed(handle);
  }
}
