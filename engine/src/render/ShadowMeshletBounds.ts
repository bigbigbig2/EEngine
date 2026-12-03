import { beginNativeComputePass } from "../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import type { ViewGeometryExecution } from "./ViewGeometryExecution.js";
import { SHADOW_BOUNDS_HEADER_BYTES, SHADOW_BOUNDS_STRIDE } from "../gpu/GpuShadowBoundsAbi.js";
import { SHADOW_MESHLET_BOUNDS_WGSL } from "../shaders/shadow_meshlet_bounds.js";
import { VSM_WPO_INACTIVE_FRAME, type VsmFoliageWpoFrame } from "../shaders/vsm/vsm_foliage_wpo.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../gpu/ResourceAccounting.js";

const boundsPipelines = new WeakMap<GPUDevice, ReturnType<typeof createBoundsPipelines>>();
function createBoundsPipelines(device: GPUDevice) {
  const layout = device.createBindGroupLayout({
    label: "Shadow Geometry/bounds source layout",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      ...[0, 1, 2].map((_, index) => ({
        binding: index + 1,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "read-only-storage" as const }
      })),
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const dispatchLayout = device.createBindGroupLayout({
    label: "Shadow Geometry/bounds dispatch layout",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
    ]
  });
  const module = device.createShaderModule({
    label: "Shadow Geometry/tight bounds",
    code: SHADOW_MESHLET_BOUNDS_WGSL
  });
  const begin = new PreparedComputePipeline(device, {
    label: "Shadow Geometry/prepare bounds pipeline",
    layout: device.createPipelineLayout({
      label: "Shadow Geometry/prepare bounds pipeline layout",
      bindGroupLayouts: [layout, dispatchLayout]
    }),
    compute: { module, entryPoint: "begin" }
  });
  const produce = new PreparedComputePipeline(device, {
    label: "Shadow Geometry/produce bounds pipeline",
    layout: device.createPipelineLayout({
      label: "Shadow Geometry/produce bounds pipeline layout",
      bindGroupLayouts: [layout]
    }),
    compute: { module, entryPoint: "main" }
  });

  return { layout, dispatchLayout, begin, produce };
}
function obtainBoundsPipelines(device: GPUDevice) {
  let pipelines = boundsPipelines.get(device);
  if (!pipelines) {
    pipelines = createBoundsPipelines(device);
    boundsPipelines.set(device, pipelines);
  }
  return pipelines;
}

/** Geometry-owned per-frame bounds of its independent shadow selection.
 * Cost: 32W+112 bytes; two dispatches, actual-count indirect, AABB affine
 * projection/work, one sequential write/work. No vertex payload/history/copy. */
interface SharedShadowBoundsLease {
  readonly buffer: GPUBuffer;
  readonly handle?: ResourceHandle;
  readonly owners: Set<ShadowMeshletBounds>;
}

export class ShadowMeshletBounds {
  static async preparePipelines(device: GPUDevice): Promise<void> {
    const { begin, produce } = obtainBoundsPipelines(device);
    await Promise.all([begin.prepare(), produce.prepare()]);
  }

  async preparePipelines(): Promise<void> {
    await Promise.all([this.begin.prepare(), this.produce.prepare()]);
  }

  readonly records: GPUBuffer;
  private readonly recordsLease: SharedShadowBoundsLease;
  private readonly constants: GPUBuffer;
  private readonly dispatch: GPUBuffer;
  private readonly begin: PreparedComputePipeline;
  private readonly produce: PreparedComputePipeline;
  private readonly group: GPUBindGroup;
  private readonly dispatchLayout: GPUBindGroupLayout;
  private readonly dispatchGroups = new Map<GPUBuffer, GPUBindGroup>();
  private readonly handles: ResourceHandle[] = [];
  private destroyed = false;
  private readonly values = new Float32Array(28);

  constructor(
    private readonly device: GPUDevice,
    readonly work: ViewGeometryExecution,
    private readonly accounting?: ResourceAccounting,
    reuse?: ShadowMeshletBounds
  ) {
    const borrowed = [work.refs, work.instances, work.resident];
    const size = SHADOW_BOUNDS_HEADER_BYTES + work.capacity.refs * SHADOW_BOUNDS_STRIDE;
    if (size > device.limits.maxStorageBufferBindingSize || size > device.limits.maxBufferSize) {
      throw new RangeError("Shadow batch bounds exceed negotiated limits");
    }
    if (reuse && !reuse.destroyed && reuse.device === device && reuse.records.size >= size) {
      this.recordsLease = reuse.recordsLease;
      this.recordsLease.owners.add(this);
      this.records = this.recordsLease.buffer;
    } else {
      const records = device.createBuffer({
        label: "Shadow Geometry/meshlet bounds",
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      const handle = accounting?.created(
        {
          kind: "buffer",
          category: "transient",
          owner: "ShadowMeshletBounds",
          bytes: records.size,
          label: records.label
        },
        records
      );
      this.recordsLease = { buffer: records, handle, owners: new Set([this]) };
      this.records = records;
    }
    this.constants = device.createBuffer({
      label: "Shadow Geometry/bounds constants",
      size: 112,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.dispatch = device.createBuffer({
      label: "Shadow Geometry/bounds actual dispatch",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
    });
    new Uint32Array(this.values.buffer).set(
      [work.capacity.refs, device.limits.maxComputeWorkgroupsPerDimension, 0, 0],
      16
    );
    const { layout, dispatchLayout, begin, produce } = obtainBoundsPipelines(device);
    this.dispatchLayout = dispatchLayout;
    this.begin = begin;
    this.produce = produce;
    this.group = device.createBindGroup({
      label: "Shadow Geometry/bounds source group",
      layout,
      entries: [this.constants, ...borrowed.slice(0, 3), this.records, ...borrowed.slice(3)].map(
        (buffer, binding) => ({ binding, resource: { buffer } })
      )
    });
    for (const buffer of [this.constants, this.dispatch]) {
      if (accounting) {
        this.handles.push(
          accounting.created(
            {
              kind: "buffer",
              category: "transient",
              owner: "ShadowMeshletBounds",
              bytes: buffer.size,
              label: buffer.label
            },
            buffer
          )
        );
      }
    }
    void device.lost.then(() => this.destroy());
  }

  encode(
    command: GPUCommandContext,
    lightView: ArrayLike<number>,
    allocation: GPUBuffer,
    wpo: VsmFoliageWpoFrame = VSM_WPO_INACTIVE_FRAME
  ): void {
    let dispatchGroup = this.dispatchGroups.get(allocation);
    if (!dispatchGroup) {
      dispatchGroup = this.device.createBindGroup({
        label: "Shadow Geometry/bounds dispatch group",
        layout: this.dispatchLayout,
        entries: [
          { binding: 0, resource: { buffer: this.dispatch } },
          { binding: 1, resource: { buffer: allocation } }
        ]
      });
      this.dispatchGroups.set(allocation, dispatchGroup);
    }
    this.values.set(lightView, 0);
    this.values.set(
      wpo.enabled ? [wpo.origin[0], wpo.origin[1], wpo.origin[2], wpo.disableDistance] : [0, 0, 0, 0],
      20
    );
    this.values.set(
      wpo.enabled
        ? [wpo.separateStaticDynamic ? 1 : 0, wpo.fadeRatio, wpo.maxDisplacement, 0]
        : [0, wpo.fadeRatio, 0, 0],
      24
    );
    command.writeBuffer(this.constants, 0, this.values.buffer, 0, 112);
    const begin = beginNativeComputePass(command, 127, { label: "Shadow Geometry/prepare bounds" });
    begin.setPipeline(this.begin.requirePrepared());
    begin.setBindGroup(0, this.group);
    begin.setBindGroup(1, dispatchGroup);
    begin.dispatchWorkgroups(1);
    begin.end();
    const produce = beginNativeComputePass(command, 128, { label: "Shadow Geometry/meshlet bounds" });
    produce.setPipeline(this.produce.requirePrepared());
    produce.setBindGroup(0, this.group);
    produce.dispatchWorkgroupsIndirect(this.dispatch, 0);
    produce.end();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.recordsLease.owners.delete(this);
    if (this.recordsLease.owners.size === 0) {
      this.recordsLease.buffer.destroy();
      if (this.recordsLease.handle) {
        this.accounting?.destroyed(this.recordsLease.handle);
      }
    }
    this.constants.destroy();
    this.dispatch.destroy();
    this.dispatchGroups.clear();
    for (const handle of this.handles) {
      this.accounting?.destroyed(handle);
    }
    this.handles.length = 0;
  }

  retire(): void {
    if (this.recordsLease.owners.size === 1 && this.recordsLease.handle) {
      this.accounting?.setRetired(this.recordsLease.handle, true);
    }
    for (const handle of this.handles) {
      this.accounting?.setRetired(handle, true);
    }
  }
}
