import { beginNativeComputePass } from "../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import type { ViewGeometryExecution } from "./ViewGeometryExecution.js";
import { SHADOW_BOUNDS_HEADER_BYTES, SHADOW_BOUNDS_STRIDE } from "../gpu/GpuShadowBoundsAbi.js";
import { VSM_MAX_CLIP_LEVELS } from "../gpu/GpuVsmProjectionAbi.js";
import { SHADOW_MESHLET_BOUNDS_WGSL } from "../shaders/shadow_meshlet_bounds.js";
import { VSM_WPO_INACTIVE_FRAME, type VsmFoliageWpoFrame } from "../shaders/vsm/vsm_foliage_wpo.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../gpu/ResourceAccounting.js";

const SHADOW_BOUNDS_CONSTANT_WORDS = 28 + VSM_MAX_CLIP_LEVELS * 4;
const SHADOW_BOUNDS_CONSTANT_BYTES = SHADOW_BOUNDS_CONSTANT_WORDS * 4;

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
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      // Card H2 (VSM 2.0): packed vsm_cull_aux (5th storage binding <= 15 limit).
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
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
  private readonly dummyCullAux: GPUBuffer;
  private readonly begin: PreparedComputePipeline;
  private readonly produce: PreparedComputePipeline;
  private readonly sourceLayout: GPUBindGroupLayout;
  private readonly sourceGroups = new Map<GPUBuffer, GPUBindGroup>();
  private readonly dispatchLayout: GPUBindGroupLayout;
  private readonly dispatchGroups = new Map<GPUBuffer, GPUBindGroup>();
  private readonly handles: ResourceHandle[] = [];
  private destroyed = false;
  private readonly values = new Float32Array(SHADOW_BOUNDS_CONSTANT_WORDS);
  private readonly uintValues = new Uint32Array(this.values.buffer);

  constructor(
    private readonly device: GPUDevice,
    readonly work: ViewGeometryExecution,
    private readonly accounting?: ResourceAccounting,
    reuse?: ShadowMeshletBounds
  ) {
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
      size: SHADOW_BOUNDS_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.dispatch = device.createBuffer({
      label: "Shadow Geometry/bounds actual dispatch",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
    });
    this.dummyCullAux = device.createBuffer({
      label: "Shadow Geometry/dummy cull aux",
      size: 64,
      usage: GPUBufferUsage.STORAGE
    });
    this.uintValues.set(
      [work.capacity.refs, device.limits.maxComputeWorkgroupsPerDimension, 0, 0],
      16
    );
    const { layout, dispatchLayout, begin, produce } = obtainBoundsPipelines(device);
    this.sourceLayout = layout;
    this.dispatchLayout = dispatchLayout;
    this.begin = begin;
    this.produce = produce;
    this.obtainSourceGroup(this.dummyCullAux);
    for (const buffer of [this.constants, this.dispatch, this.dummyCullAux]) {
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

  private obtainSourceGroup(cullAux: GPUBuffer): GPUBindGroup {
    let group = this.sourceGroups.get(cullAux);
    if (!group) {
      group = this.device.createBindGroup({
        label: "Shadow Geometry/bounds source group",
        layout: this.sourceLayout,
        entries: [
          { binding: 0, resource: { buffer: this.constants } },
          { binding: 1, resource: { buffer: this.work.refs } },
          { binding: 2, resource: { buffer: this.work.instances } },
          { binding: 3, resource: { buffer: this.work.resident } },
          { binding: 4, resource: { buffer: this.records } },
          { binding: 5, resource: { buffer: cullAux } }
        ]
      });
      this.sourceGroups.set(cullAux, group);
    }
    return group;
  }

  encode(
    command: GPUCommandContext,
    lightView: ArrayLike<number>,
    allocation: GPUBuffer,
    wpo: VsmFoliageWpoFrame = VSM_WPO_INACTIVE_FRAME,
    cullAux?: Readonly<{
      buffer: GPUBuffer;
      clipOriginExtent: readonly (readonly [number, number, number, number])[];
      pagesPerAxis: number;
    }>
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
    const sourceGroup = this.obtainSourceGroup(cullAux?.buffer ?? this.dummyCullAux);
    this.values.set(lightView, 0);
    const clipCount = cullAux ? Math.min(VSM_MAX_CLIP_LEVELS, cullAux.clipOriginExtent.length) : 0;
    this.uintValues[18] = clipCount >>> 0;
    this.uintValues[19] = (cullAux?.pagesPerAxis ?? 0) >>> 0;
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
    for (let i = 0; i < clipCount; i++) {
      this.values.set(cullAux!.clipOriginExtent[i]!, 28 + i * 4);
    }
    command.writeBuffer(this.constants, 0, this.values.buffer, 0, SHADOW_BOUNDS_CONSTANT_BYTES);
    const begin = beginNativeComputePass(command, 127, { label: "Shadow Geometry/prepare bounds" });
    begin.setPipeline(this.begin.requirePrepared());
    begin.setBindGroup(0, sourceGroup);
    begin.setBindGroup(1, dispatchGroup);
    begin.dispatchWorkgroups(1);
    begin.end();
    const produce = beginNativeComputePass(command, 128, { label: "Shadow Geometry/meshlet bounds" });
    produce.setPipeline(this.produce.requirePrepared());
    produce.setBindGroup(0, sourceGroup);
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
    this.dummyCullAux.destroy();
    this.sourceGroups.clear();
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
