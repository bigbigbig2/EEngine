import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline } from "./PreparedPipeline.js";
import type { ResourceAccounting, ResourceHandle } from "./ResourceAccounting.js";

export const VT_PREVIEW_SIZE = 384;

export interface VirtualTextureAtlasFrame {
  readonly frame: number;
  readonly source: number;
  readonly layer: number;
  readonly format: GPUTextureFormat;
  readonly rgba: Uint8ClampedArray<ArrayBuffer>;
}

export interface VirtualTextureAtlasInput {
  readonly source: number;
  readonly layer: number;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly kind: number;
  readonly occupied: readonly number[];
}

export const VIRTUAL_TEXTURE_ATLAS_PREVIEW_WGSL = /* wgsl */ `
struct Settings { info: vec4u, first: vec4u, second: vec4u }
@group(0) @binding(0) var atlas: texture_2d_array<f32>;
@group(0) @binding(1) var output: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> settings: Settings;
fn encode_srgb(value: vec3f) -> vec3f {
  return select(1.055 * pow(max(value, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055, value * 12.92, value <= vec3f(0.0031308));
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if any(id.xy >= vec2u(${VT_PREVIEW_SIZE}u)) { return; }
  let source = id.xy * textureDimensions(atlas) / vec2u(${VT_PREVIEW_SIZE}u);
  let tile = source / 144u;
  let slot = tile.y * 16u + tile.x;
  let word = select(settings.first[(slot / 32u) % 4u], settings.second[(slot / 32u) % 4u], slot >= 128u);
  var color = vec3f(0.025);
  if (word & (1u << (slot % 32u))) != 0u {
    color = textureLoad(atlas, vec2i(source), i32(settings.info.x), 0).rgb;
    switch settings.info.y {
      case 1u: { color = encode_srgb(color); }
      case 2u: { let normal = color.rg * 2.0 - 1.0; color.b = 0.5 + 0.5 * sqrt(max(0.0, 1.0 - dot(normal, normal))); }
      case 3u: { color = vec3f(color.r); }
      default: {}
    }
  }
  textureStore(output, vec2i(id.xy), vec4f(color, 1.0));
}
`;

export class VirtualTextureAtlasPreview {
  private readonly pipeline: PreparedComputePipeline;
  private readonly target: GPUTexture;
  private readonly targetView: GPUTextureView;
  private readonly settings: GPUBuffer;
  private readonly readback: GPUBuffer;
  private readonly handles: ResourceHandle[] = [];
  private stopped = false;
  private ready = false;
  private busy = false;
  private fence: Promise<void> = Promise.resolve();
  private latest: VirtualTextureAtlasFrame | null = null;
  error: string | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    const bytes = VT_PREVIEW_SIZE * VT_PREVIEW_SIZE * 4;
    this.target = device.createTexture({
      label: "VT/debug atlas preview",
      size: [VT_PREVIEW_SIZE, VT_PREVIEW_SIZE],
      format: "rgba8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
    });
    this.targetView = this.target.createView();
    this.settings = device.createBuffer({
      label: "VT/debug atlas settings", size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.readback = device.createBuffer({
      label: "VT/debug atlas readback", size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    for (const [resource, kind, size] of [[this.target, "texture", bytes], [this.settings, "buffer", 48], [this.readback, "buffer", bytes]] as const) {
      const handle = accounting?.created({ kind, category: "profiler", owner: "VirtualTextureAtlasPreview", label: resource.label, bytes: size }, resource);
      if (handle) this.handles.push(handle);
    }
    this.pipeline = new PreparedComputePipeline(device, {
      label: "VT/debug atlas preview", layout: "auto",
      compute: {
        module: device.createShaderModule({ label: "VT/debug atlas preview", code: VIRTUAL_TEXTURE_ATLAS_PREVIEW_WGSL }),
        entryPoint: "main"
      }
    });
    void this.pipeline.prepare().then(
      () => { this.ready = true; },
      (error: unknown) => { if (!this.stopped) this.error = String(error); }
    );
  }

  get image(): VirtualTextureAtlasFrame | null {
    return this.latest;
  }

  encode(command: GPUCommandContext, input: VirtualTextureAtlasInput, frame: number): boolean {
    if (this.stopped || this.busy || !this.ready || this.error) return false;
    this.busy = true;
    this.fence = command.gpuDone.catch(() => undefined);
    const words = new Uint32Array(12);
    words.set([input.layer, input.kind, 0, 0]);
    for (const slot of input.occupied) words[4 + Math.floor(slot / 32)]! |= 1 << (slot % 32);
    command.writeBuffer(this.settings, 0, words.buffer, 0, words.byteLength);
    const pipeline = this.pipeline.requirePrepared();
    const group = this.device.createBindGroup({
      label: "VT/debug atlas preview", layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: input.view },
        { binding: 1, resource: this.targetView },
        { binding: 2, resource: { buffer: this.settings } }
      ]
    });
    const pass = command.gpu_encoder.beginComputePass({ label: "VT/debug atlas preview" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(VT_PREVIEW_SIZE / 8, VT_PREVIEW_SIZE / 8);
    pass.end();
    command.gpu_encoder.copyTextureToBuffer(
      { texture: this.target },
      { buffer: this.readback, bytesPerRow: VT_PREVIEW_SIZE * 4 },
      [VT_PREVIEW_SIZE, VT_PREVIEW_SIZE]
    );
    command.onAborted.addOne(() => { this.busy = false; });
    command.onFinished.addOne(() => {
      this.fence = command.gpuDone;
      void this.read(input, frame);
    });
    return true;
  }

  private async read(input: VirtualTextureAtlasInput, frame: number): Promise<void> {
    try {
      await this.readback.mapAsync(GPUMapMode.READ);
      if (!this.stopped) {
        this.latest = {
          frame, source: input.source, layer: input.layer, format: input.texture.format,
          rgba: new Uint8ClampedArray(this.readback.getMappedRange().slice(0))
        };
      }
      this.readback.unmap();
    } catch (error) {
      if (!this.stopped) this.error = String(error);
    } finally {
      this.busy = false;
    }
  }

  destroy(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.latest = null;
    void this.fence.catch(() => undefined).then(() => {
      this.target.destroy();
      this.settings.destroy();
      this.readback.destroy();
      for (const handle of this.handles) this.accounting?.destroyed(handle);
      this.handles.length = 0;
    });
  }
}
