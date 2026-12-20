import { beginNativeComputePass } from "../devtools/NativeScopes.js";
import {
  VSM_DIMENSIONS_WORD,
  VSM_SHADOW_DOMAIN_HEADER_BYTES,
  VSM_SHADOW_DOMAIN_CONSTANT_BYTES
} from "../gpu/GpuVsmProjectionAbi.js";
import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { SHADOW_TILE_BUILD_WGSL, SHADOW_TILE_DOMAIN_BYTES } from "../shaders/shadow_tile_domain.js";
import { VSM_VIRTUAL_PAGES_PER_AXIS, VSM_PAGE_SIZE, VSM_BORDER } from "./vsm/VsmCapabilities.js";
import type { VsmDirectionalFrameConstants } from "./vsm/VsmProjection.js";
import { vsmEntriesPerClipLevel } from "./vsm/VsmPageState.js";
import { VSM_PAGE_WORK_HEADER_BYTES, VSM_PAGE_WORK_WORDS } from "../gpu/GpuVsmAdmissionAbi.js";
import type { ResourceAccounting, ResourceHandle } from "../gpu/ResourceAccounting.js";

const tilePipelines = new WeakMap<GPUDevice, PreparedComputePipeline>();
function obtainTilePipeline(device: GPUDevice): PreparedComputePipeline {
  let cached = tilePipelines.get(device);
  if (cached) {
    return cached;
  }
  const pipeline = new PreparedComputePipeline(device, {
    label: "Shadow geometry/build tile domains",
    layout: "auto",
    compute: {
      module: device.createShaderModule({ label: "Shadow tile domains", code: SHADOW_TILE_BUILD_WGSL }),
      entryPoint: "main"
    }
  });

  tilePipelines.set(device, pipeline);
  return pipeline;
}

/** Frame-local GPU selected dirty hierarchy, rebuilt inside the ordinary frame. */
export class ShadowTileDomain {
  static async preparePipelines(device: GPUDevice): Promise<void> {
    await obtainTilePipeline(device).prepare();
  }

  async preparePipelines(): Promise<void> {
    await Promise.all([this.pipeline.prepare()]);
  }

  readonly buffer: GPUBuffer;
  private readonly constants: GPUBuffer;
  private readonly pipeline: PreparedComputePipeline;
  private readonly groups = new WeakMap<GPUBuffer, GPUBindGroup>();
  private readonly header = new ArrayBuffer(VSM_SHADOW_DOMAIN_HEADER_BYTES);
  private readonly handles: ResourceHandle[] = [];
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    if (
      device.limits.maxStorageBufferBindingSize < SHADOW_TILE_DOMAIN_BYTES ||
      device.limits.maxBufferSize < SHADOW_TILE_DOMAIN_BYTES ||
      device.limits.maxUniformBufferBindingSize < VSM_SHADOW_DOMAIN_CONSTANT_BYTES ||
      device.limits.minStorageBufferOffsetAlignment > 256 ||
      device.limits.maxBindingsPerBindGroup < 16 ||
      device.limits.maxBindGroups < 3
    ) {
      throw new RangeError("Shadow tile domain exceeds negotiated device limits");
    }
    this.buffer = device.createBuffer({
      label: "Shadow geometry/selected dirty hierarchy",
      size: SHADOW_TILE_DOMAIN_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
    this.constants = device.createBuffer({
      label: "Shadow geometry/tile domain constants",
      size: VSM_SHADOW_DOMAIN_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.pipeline = obtainTilePipeline(device);
    for (const buffer of [this.buffer, this.constants]) {
      if (accounting)
        this.handles.push(
          accounting.created(
            {
              kind: "buffer",
              category: "transient",
              owner: "ShadowGeometryWork",
              bytes: buffer.size,
              label: buffer.label
            },
            buffer
          )
        );
    }
  }

  encode(command: GPUCommandContext, frame: VsmDirectionalFrameConstants, allocation: GPUBuffer): void {
    const bytes = this.header;
    new Uint8Array(bytes).fill(0);
    new Float32Array(bytes).set(frame.lightView);
    frame.clipOriginExtent.forEach((clip, level) => new Float32Array(bytes).set(clip, 16 + level * 4));
    const perLevel = vsmEntriesPerClipLevel(VSM_VIRTUAL_PAGES_PER_AXIS);
    new Uint32Array(bytes).set(
      [perLevel * frame.clipOriginExtent.length, VSM_VIRTUAL_PAGES_PER_AXIS, VSM_PAGE_SIZE, VSM_BORDER],
      VSM_DIMENSIONS_WORD
    );
    command.writeBuffer(this.constants, 0, bytes, 0, VSM_SHADOW_DOMAIN_CONSTANT_BYTES);
    command.writeBuffer(this.buffer, 0, bytes, 0, VSM_SHADOW_DOMAIN_HEADER_BYTES);
    command.clearBuffer(
      this.buffer,
      VSM_SHADOW_DOMAIN_HEADER_BYTES,
      SHADOW_TILE_DOMAIN_BYTES - VSM_SHADOW_DOMAIN_HEADER_BYTES
    );
    let group = this.groups.get(allocation);
    if (group === undefined) {
      group = this.device.createBindGroup({
        label: "Shadow geometry/selected dirty pyramid",
        layout: this.pipeline.requirePrepared().getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.constants } },
          { binding: 2, resource: { buffer: allocation } },
          { binding: 3, resource: { buffer: this.buffer, offset: VSM_SHADOW_DOMAIN_HEADER_BYTES } }
        ]
      });
      this.groups.set(allocation, group);
    }
    const pass = beginNativeComputePass(command, 129, { label: "Shadow geometry/build tile domains" });
    pass.setPipeline(this.pipeline.requirePrepared());
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil((allocation.size - VSM_PAGE_WORK_HEADER_BYTES) / (VSM_PAGE_WORK_WORDS * 4 * 64)));
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.buffer.destroy();
    this.constants.destroy();
    for (const handle of this.handles) this.accounting!.destroyed(handle);
  }
}
