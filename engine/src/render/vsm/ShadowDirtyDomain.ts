import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { SHADOW_TILE_BUILD_WGSL, SHADOW_TILE_DOMAIN_BYTES } from "../../shaders/shadow_tile_domain.js";
import { VSM_SHADOW_DOMAIN_HEADER_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_WORK_HEADER_BYTES, VSM_PAGE_WORK_WORDS } from "../../gpu/GpuVsmAdmissionAbi.js";
import { packVsmProjection, type VsmDirectionalFrameConstants } from "./VsmProjection.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { VSM_VIRTUAL_PAGES_PER_AXIS } from "./VsmCapabilities.js";
import { VSM_WPO_INACTIVE_FRAME, type VsmFoliageWpoFrame } from "../../shaders/vsm/vsm_foliage_wpo.js";

const pipelines = new WeakMap<GPUDevice, PreparedComputePipeline>();
function pipeline(device: GPUDevice): PreparedComputePipeline {
  let value = pipelines.get(device);
  if (!value) {
    value = new PreparedComputePipeline(device, {
      label: "VSM/selected dirty hierarchy",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: SHADOW_TILE_BUILD_WGSL }), entryPoint: "main" }
    });
    pipelines.set(device, value);
  }
  return value;
}

export class ShadowDirtyDomain {
  readonly buffer: GPUBuffer;
  private readonly constants: GPUBuffer;
  private readonly groups = new WeakMap<GPUBuffer, GPUBindGroup>();
  private readonly handles: ResourceHandle[] = [];
  private destroyed = false;

  static prepare(device: GPUDevice): Promise<void> {
    return pipeline(device).prepare().then(() => undefined);
  }

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    if (SHADOW_TILE_DOMAIN_BYTES > device.limits.maxStorageBufferBindingSize ||
      SHADOW_TILE_DOMAIN_BYTES > device.limits.maxBufferSize) {
      throw new RangeError("Selected dirty domain exceeds negotiated storage capacity");
    }
    this.buffer = device.createBuffer({
      label: "VSM/selected dirty hierarchy",
      size: SHADOW_TILE_DOMAIN_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    try {
      this.constants = device.createBuffer({
        label: "VSM/selected dirty hierarchy constants",
        size: 384,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
    } catch (error) {
      this.buffer.destroy();
      throw error;
    }
    for (const buffer of [this.buffer, this.constants]) {
      if (accounting) {
        this.handles.push(accounting.created({
          kind: "buffer",
          category: "transient",
          owner: "ShadowDirtyDomain",
          bytes: buffer.size,
          label: buffer.label
        }, buffer));
      }
    }
  }

  encode(
    command: GPUCommandContext,
    frame: VsmDirectionalFrameConstants,
    allocation: GPUBuffer,
    wpo: VsmFoliageWpoFrame = VSM_WPO_INACTIVE_FRAME
  ): void {
    if (this.destroyed) {
      throw new Error("Selected dirty domain is destroyed");
    }
    const bytes = packVsmProjection(frame);
    const words = new Uint32Array(bytes);
    const floats = new Float32Array(bytes);
    words.set([Math.min(16, frame.clipOriginExtent.length), VSM_VIRTUAL_PAGES_PER_AXIS, 0, 0], 80);
    // Always publish camera/wpo origin in .xyz so distance-tiered foliage shadow culling works
    // even when wpo.enabled is false (.w stays 0 so vsm_wpo_weight stays identically 0).
    const origin = wpo.enabled ? wpo.origin : frame.cameraPosition;
    floats.set(
      [origin[0], origin[1], origin[2], wpo.enabled ? wpo.disableDistance : 0],
      84
    );
    floats.set(
      wpo.enabled
        ? [wpo.separateStaticDynamic ? 1 : 0, wpo.fadeRatio, wpo.maxDisplacement, 0]
        : [0, wpo.fadeRatio, 0, 0],
      88
    );
    floats.set(
      [
        frame.settings?.alphaTestedShadowMaxDistance ?? 0,
        frame.settings?.alphaTestedLodErrorScale ?? 1,
        0,
        0
      ],
      92
    );
    command.writeBuffer(this.constants, 0, bytes, 0, 384);
    command.copyBufferToBuffer(this.constants, 0, this.buffer, 0, 384);
    command.clearBuffer(this.buffer, VSM_SHADOW_DOMAIN_HEADER_BYTES);
    const program = pipeline(this.device).requirePrepared();
    let group = this.groups.get(allocation);
    if (!group) {
      group = this.device.createBindGroup({
        layout: program.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.constants } },
          { binding: 2, resource: { buffer: allocation } },
          { binding: 3, resource: { buffer: this.buffer, offset: VSM_SHADOW_DOMAIN_HEADER_BYTES } }
        ]
      });
      this.groups.set(allocation, group);
    }
    const pass = beginNativeComputePass(command, 300, { label: "VSM/selected dirty hierarchy" });
    pass.setPipeline(program);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil((allocation.size - VSM_PAGE_WORK_HEADER_BYTES) / (VSM_PAGE_WORK_WORDS * 4 * 64)));
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.buffer.destroy();
    this.constants.destroy();
    for (const handle of this.handles) {
      this.accounting?.destroyed(handle);
    }
    this.handles.length = 0;
  }
}
