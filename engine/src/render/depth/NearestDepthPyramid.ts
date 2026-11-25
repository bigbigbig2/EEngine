import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { nearestDepthReduceWgsl } from "../../shaders/nearest_depth.js";

/** Logical mips of the pyramid; mip 0 borrows the final depth. */
export const NEAREST_DEPTH_MAX_MIPS = 7;
/** Devtools scope id of the reduction (NativeScopeCatalog). */
export const NEAREST_DEPTH_SCOPE = 238;

export function nearestDepthMipCount(width: number, height: number): number {
  return Math.min(NEAREST_DEPTH_MAX_MIPS, Math.floor(Math.log2(Math.max(width, height))) + 1);
}

/** Owned bytes: mips 1..N-1 of r32float; a 1-mip extent keeps one texel. */
export function nearestDepthBytes(width: number, height: number): number {
  const mipCount = nearestDepthMipCount(width, height);
  let bytes = mipCount === 1 ? 4 : 0;
  for (let mip = 1; mip < mipCount; mip++) {
    bytes += 4 * Math.max(1, width >> mip) * Math.max(1, height >> mip);
  }
  return bytes;
}

interface ReducePipelines {
  readonly first: GPUComputePipeline;
  readonly reduce: GPUComputePipeline;
}

const pipelines = new WeakMap<GPUDevice, Promise<ReducePipelines>>();
const resolved = new WeakMap<GPUDevice, ReducePipelines>();

/** Two device pipelines, prepared once before the first frame that needs them. */
export function prepareNearestDepthPipelines(device: GPUDevice): Promise<void> {
  let pending = pipelines.get(device);
  if (pending === undefined) {
    const layout = (raw: boolean) =>
      device.createBindGroupLayout({
        label: `NearestDepth/${raw ? "first" : "reduce"} layout`,
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: raw ? "depth" : "unfilterable-float" }
          },
          {
            binding: 1,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { format: "r32float", access: "write-only" }
          }
        ]
      });
    const create = (raw: boolean) =>
      device.createComputePipelineAsync({
        label: `NearestDepth/${raw ? "first" : "reduce"}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout(raw)] }),
        compute: {
          module: device.createShaderModule({ label: "NearestDepth/reduce", code: nearestDepthReduceWgsl(raw) }),
          entryPoint: "main"
        }
      });
    pending = Promise.all([create(true), create(false)]).then(([first, reduce]) => {
      const value = { first, reduce };
      resolved.set(device, value);
      return value;
    });
    pipelines.set(device, pending);
    const failed = pending;
    void failed.catch(() => {
      if (pipelines.get(device) === failed) {
        pipelines.delete(device);
      }
    });
  }
  return pending.then(() => undefined);
}

/**
 * Per-View owner of the public `nearest-depth` product: one r32float texture at
 * half internal extent holding logical mips 1..6 of the nearest (maximum) reverse
 * depth. One producer per frame; SSSR and GI screen probes only read it.
 */
export class NearestDepthPyramid {
  private resource: GPUTexture | null = null;
  private handle: ResourceHandle | null = null;
  private mipViews: GPUTextureView[] = [];
  private depthView: { readonly texture: GPUTexture; readonly view: GPUTextureView } | null = null;
  private groups: { readonly depth: GPUTexture; readonly groups: readonly GPUBindGroup[] } | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get texture(): GPUTexture {
    if (this.resource === null) {
      throw new Error("Nearest depth pyramid is not allocated");
    }
    return this.resource;
  }

  get byteLength(): number {
    return this.resource === null ? 0 : nearestDepthBytes(this.resource.width * 2, this.resource.height * 2);
  }

  /** Allocate for the internal extent; a replaced texture retires after `fence`. */
  prepare(width: number, height: number, fence: Promise<unknown>): GPUTexture {
    const targetWidth = Math.max(1, width >> 1);
    const targetHeight = Math.max(1, height >> 1);
    const mipLevelCount = Math.max(1, nearestDepthMipCount(width, height) - 1);
    const current = this.resource;
    if (
      current !== null &&
      current.width === targetWidth &&
      current.height === targetHeight &&
      current.mipLevelCount === mipLevelCount
    ) {
      return current;
    }
    this.retire(fence);
    const texture = this.device.createTexture({
      label: "NearestDepth/reverse-Z mips 1..6",
      size: [targetWidth, targetHeight],
      format: "r32float",
      mipLevelCount,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    this.resource = texture;
    this.handle =
      this.accounting?.created(
        {
          kind: "texture",
          category: "resident",
          owner: "NearestDepth",
          label: texture.label,
          bytes: nearestDepthBytes(width, height)
        },
        texture
      ) ?? null;
    this.mipViews = Array.from({ length: mipLevelCount }, (_, mip) =>
      texture.createView({ baseMipLevel: mip, mipLevelCount: 1 })
    );
    this.groups = null;
    return texture;
  }

  /** Mips 1..N-1 from the final depth; one 8x8 dispatch per mip. */
  encode(command: GPUCommandContext, depth: GPUTexture): void {
    const texture = this.texture;
    const reduce = resolved.get(this.device);
    if (reduce === undefined) {
      throw new Error("Nearest depth pipelines were not prepared");
    }
    if (
      Math.max(1, depth.width >> 1) !== texture.width ||
      Math.max(1, depth.height >> 1) !== texture.height
    ) {
      throw new Error("Nearest depth pyramid does not match the depth extent");
    }
    if (this.depthView?.texture !== depth) {
      this.depthView = { texture: depth, view: depth.createView() };
      this.groups = null;
    }
    if (this.groups === null || this.groups.depth !== depth) {
      const groups: GPUBindGroup[] = [];
      for (let mip = 0; mip < texture.mipLevelCount; mip++) {
        const pipeline = mip === 0 ? reduce.first : reduce.reduce;
        groups.push(
          this.device.createBindGroup({
            label: `NearestDepth/mip ${mip + 1}`,
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: mip === 0 ? this.depthView.view : this.mipViews[mip - 1]! },
              { binding: 1, resource: this.mipViews[mip]! }
            ]
          })
        );
      }
      this.groups = { depth, groups };
    }
    for (let mip = 0; mip < texture.mipLevelCount; mip++) {
      const pass = beginNativeComputePass(command, NEAREST_DEPTH_SCOPE, { label: `NearestDepth/mip ${mip + 1}` });
      pass.setPipeline(mip === 0 ? reduce.first : reduce.reduce);
      pass.setBindGroup(0, this.groups.groups[mip]!);
      pass.dispatchWorkgroups(
        Math.ceil(Math.max(1, texture.width >> mip) / 8),
        Math.ceil(Math.max(1, texture.height >> mip) / 8)
      );
      pass.end();
    }
  }

  retire(fence: Promise<unknown>): void {
    const texture = this.resource;
    const handle = this.handle;
    this.resource = null;
    this.handle = null;
    this.mipViews = [];
    this.groups = null;
    this.depthView = null;
    if (texture === null) {
      return;
    }
    if (handle !== null) {
      this.accounting!.setRetired(handle, true);
    }
    const destroy = () => {
      texture.destroy();
      if (handle !== null) {
        this.accounting!.destroyed(handle);
      }
    };
    void fence.then(destroy, destroy);
  }
}
