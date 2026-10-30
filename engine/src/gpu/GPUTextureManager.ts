/**
 * GPUTextureManager：负责 GPU 资源、数据上传或 GPU 驱动渲染基础设施。
 */

import type { Texture } from "../texture/Texture.js";
import { TextureFlags } from "../texture/TextureFlags.js";
import { GPUTextureContext } from "./GPUTextureContext.js";
import { id, nativeTextureDescriptor } from "./GPUTextureDescriptors.js";
import { requireTextureImage, shadeTextureDescriptor, uploadTextureImage } from "./GPUTextureUpload.js";
import { MipmapGenerator } from "./MipmapGenerator.js";
import type { GraphicsContext } from "./GraphicsContext.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";

export class GPUTextureManager {
  private readonly byTexture = new Map<Texture, GPUTextureContext>();
  private readonly shared = new Map<string, GPUTextureContext>();
  readonly mipmaps: MipmapGenerator;

  private readonly device: GPUDevice;

  constructor(graphics: GraphicsContext) {
    this.device = graphics.device;
    this.mipmaps = new MipmapGenerator(graphics);
  }

  obtain(texture: Texture): GPUTextureContext {
    let context = this.byTexture.get(texture);
    if (context === undefined) {
      context = this.contextFromTexture(texture);
      this.byTexture.set(texture, context);
    }
    return context;
  }

  contextFromTexture(texture: Texture): GPUTextureContext {
    const image = requireTextureImage(texture);
    const descriptor = shadeTextureDescriptor(texture);
    const key = sharedTextureKey(image.id, descriptor);
    const existing = this.shared.get(key);
    if (existing !== undefined) return existing;

    const context = this.contextFromDescriptor(descriptor);
    uploadTextureImage(image, context.gpu_texture, this.device.queue);
    if ((texture.flags & TextureFlags.GenerateMipMaps) !== 0) {
      this.mipmaps.schedule(context.gpu_texture, descriptor, texture.mipmapGenerationFilter);
    }
    this.shared.set(key, context);
    return context;
  }

  contextFromDescriptor(descriptor: GPUTextureDescriptor | id): GPUTextureContext {
    return new GPUTextureContext(this.device, nativeTextureDescriptor(descriptor));
  }

  update(command?: GPUCommandContext): void {
    this.mipmaps.update(1, command);
  }

  get pending_mipmap_count(): number {
    return this.mipmaps.pending_count;
  }

  get gpu_memory_usage(): number {
    let usage = 0;
    for (const context of this.shared.values()) {
      usage += context.gpu_memory_usage;
    }
    return usage;
  }

  destroy(): void {
    // Descriptor-created contexts are borrowed by RenderTargets and destroyed
    // there. Only imported image contexts and the cold mip owner belong here.
    const contexts = new Set([...this.shared.values(), ...this.byTexture.values()]);
    for (const context of contexts) {
      context.destroy();
    }
    this.shared.clear();
    this.byTexture.clear();
    this.mipmaps.destroy();
  }
}

function sharedTextureKey(sourceId: number, descriptor: GPUTextureDescriptor): string {
  const size = Array.from(descriptor.size as Iterable<number>);
  return JSON.stringify({
    sourceId,
    label: descriptor.label ?? "",
    size,
    format: descriptor.format,
    usage: descriptor.usage,
    mipLevelCount: descriptor.mipLevelCount ?? 1,
    sampleCount: descriptor.sampleCount ?? 1,
    dimension: descriptor.dimension ?? "2d",
    viewFormats: descriptor.viewFormats ?? [],
  });
}
