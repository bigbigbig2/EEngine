import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { FrameGraph, type PassBuilder } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { resolveTextureView } from "../RenderTargetViews.js";

const UNIFORM_STRIDE = 256;
const BLOOM_PASS_SLOTS = 9;
const MAX_CACHED_EXTENTS = 8;

const WGSL = /* wgsl */ `
struct Size {
  width: u32,
  height: u32,
};

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var output: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> size: Size;
@group(0) @binding(3) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(4) var bloom_sampler: sampler;

fn load_clamped(tex: texture_2d<f32>, p: vec2i) -> vec3f {
  let d = vec2i(textureDimensions(tex));
  return textureLoad(tex, clamp(p, vec2i(0), d - vec2i(1)), 0).rgb;
}

fn bright_sample(c: vec3f, p: f32) -> vec3f {
  // Smooth luma-preserving firefly compression in scene units before downsampling:
  // preserves exact linear threshold for normal emissives (<= 3x white) while preventing
  // 50,000-radiance physical solar disk pixels from exploding across all 9 bloom mips.
  let s = max(c / p, vec3f(0.0));
  let l = dot(s, vec3f(0.2126, 0.7152, 0.0722));
  if (l <= 1.0) {
    return vec3f(0.0);
  }
  const KNEE: f32 = 2.5;
  const CAP: f32 = 5.2;
  var mapped = s;
  if (l > KNEE) {
    let over = l - KNEE;
    let span = CAP - KNEE;
    let soft_l = KNEE + (over * span) / (over + span);
    mapped = s * (soft_l / max(l, 1e-6));
  }
  return max(mapped - vec3f(1.0), vec3f(0.0)) * p;
}

@compute @workgroup_size(8, 8)
fn extract(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= size.width || id.y >= size.height) {
    return;
  }
  let p = vec2i(id.xy) * 2;
  let pre = max(pre_exposure[0], 1e-6);
  var c = vec3f(0.0);
  // Four bilinear Gaussian samples expand to this separable 4x4 kernel;
  // per-tap firefly compression prevents single sun pixels from flooding the 4x4 footprint.
  let weights = array<f32, 4>(1.0, 3.0, 3.0, 1.0);
  for (var y = 0; y < 4; y++) {
    for (var x = 0; x < 4; x++) {
      c += weights[x] * weights[y] * bright_sample(load_clamped(source, p + vec2i(x - 1, y - 1)), pre);
    }
  }
  textureStore(output, vec2i(id.xy), vec4f(c / 64.0, 1.0));
}

@compute @workgroup_size(8, 8)
fn downsample(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= size.width || id.y >= size.height) {
    return;
  }
  let source_size = vec2f(textureDimensions(source));
  let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(f32(size.width), f32(size.height));
  let texel = 1.0 / source_size;
  var c = vec3f(0.0);
  if (u32(source_size.x) % 2u == 0u && u32(source_size.y) % 2u == 0u) {
    // Filament bloomDownsample9: 6x6 support, nine bilinear taps.
    let shift = texel * (1.5 + 0.261629);
    let wa = 7.46602 / 32.0;
    let wb = 1.0 - 2.0 * wa;
    c = textureSampleLevel(source, bloom_sampler, uv, 0.0).rgb * (wb * wb);
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        if (x == 0 && y == 0) {
          continue;
        }
        let weight = select(wa, wb, x == 0) * select(wa, wb, y == 0);
        c += textureSampleLevel(source, bloom_sampler, uv + vec2f(f32(x), f32(y)) * shift, 0.0).rgb * weight;
      }
    }
  } else {
    // Filament bloomDownsample: five weighted 4x4 boxes, 13 taps.
    let d = texel;
    let center = textureSampleLevel(source, bloom_sampler, uv, 0.0).rgb;
    let lt = textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x, -d.y), 0.0).rgb;
    let rt = textureSampleLevel(source, bloom_sampler, uv + vec2f(d.x, -d.y), 0.0).rgb;
    let rb = textureSampleLevel(source, bloom_sampler, uv + vec2f(d.x, d.y), 0.0).rgb;
    let lb = textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x, d.y), 0.0).rgb;
    let lt2 = textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x, -2.0 * d.y), 0.0).rgb;
    let rt2 = textureSampleLevel(source, bloom_sampler, uv + vec2f(2.0 * d.x, -2.0 * d.y), 0.0).rgb;
    let rb2 = textureSampleLevel(source, bloom_sampler, uv + vec2f(2.0 * d.x, 2.0 * d.y), 0.0).rgb;
    let lb2 = textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x, 2.0 * d.y), 0.0).rgb;
    let left = textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x, 0.0), 0.0).rgb;
    let top = textureSampleLevel(source, bloom_sampler, uv + vec2f(0.0, -2.0 * d.y), 0.0).rgb;
    let right = textureSampleLevel(source, bloom_sampler, uv + vec2f(2.0 * d.x, 0.0), 0.0).rgb;
    let bottom = textureSampleLevel(source, bloom_sampler, uv + vec2f(0.0, 2.0 * d.y), 0.0).rgb;
    c = (lt + rt + rb + lb) * 0.125 +
      (4.0 * center + 2.0 * (left + top + right + bottom) + lt2 + rt2 + rb2 + lb2) * 0.03125;
  }
  textureStore(output, vec2i(id.xy), vec4f(c, 1.0));
}

@group(1) @binding(0) var low: texture_2d<f32>;
@group(1) @binding(1) var high: texture_2d<f32>;
@group(1) @binding(2) var up_output: texture_storage_2d<rgba16float, write>;
@group(1) @binding(3) var<uniform> up_size: Size;
@group(1) @binding(4) var up_sampler: sampler;

@compute @workgroup_size(8, 8)
fn upsample(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= up_size.width || id.y >= up_size.height) {
    return;
  }
  let p = vec2i(id.xy);
  let h = load_clamped(high, p);
  let uv = (vec2f(p) + vec2f(0.5)) / vec2f(f32(up_size.width), f32(up_size.height));
  let d = 1.0 / vec2f(textureDimensions(high));
  // Filament High bloomUpsample: center 4, edges 2, corners 1.
  var b = 4.0 * textureSampleLevel(low, up_sampler, uv, 0.0).rgb;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) {
        continue;
      }
      let weight = select(1.0, 2.0, x == 0 || y == 0);
      b += weight * textureSampleLevel(low, up_sampler, uv + vec2f(f32(x), f32(y)) * d, 0.0).rgb;
    }
  }
  textureStore(up_output, p, vec4f(h + b / 16.0, 1.0));
}
`;

export class BloomPass {
  private readonly sampler: GPUSampler;
  private readonly extractLayout: GPUBindGroupLayout;
  private readonly downLayout: GPUBindGroupLayout;
  private readonly upLayout: GPUBindGroupLayout;
  private readonly extractPipeline: PreparedComputePipeline;
  private readonly downPipeline: PreparedComputePipeline;
  private readonly upPipeline: PreparedComputePipeline;
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly sizeBuffers = new Map<string, GPUBuffer>();
  private readonly retiredSizeBuffers: GPUBuffer[] = [];

  constructor(private readonly device: GPUDevice) {
    this.sampler = device.createSampler({
      label: "Bloom/linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    const module = device.createShaderModule({ label: "Bloom High core", code: WGSL });
    this.extractLayout = device.createBindGroupLayout({
      label: "Bloom/extract layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 8 } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ]
    });
    this.downLayout = device.createBindGroupLayout({
      label: "Bloom/downsample layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 8 } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ]
    });
    this.upLayout = device.createBindGroupLayout({
      label: "Bloom/upsample layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 8 } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ]
    });
    const emptyLayout = device.createBindGroupLayout({ label: "Bloom/empty layout", entries: [] });
    this.extractPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/extract",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.extractLayout] }),
      compute: { module, entryPoint: "extract" }
    });
    this.downPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/downsample",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.downLayout] }),
      compute: { module, entryPoint: "downsample" }
    });
    this.upPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/upsample",
      layout: device.createPipelineLayout({ bindGroupLayouts: [emptyLayout, this.upLayout] }),
      compute: { module, entryPoint: "upsample" }
    });
  }

  async preparePipelines(): Promise<void> {
    await Promise.all([
      this.extractPipeline.prepare(),
      this.downPipeline.prepare(),
      this.upPipeline.prepare()
    ]);
  }

  private obtainSizeBuffer(width: number, height: number): GPUBuffer {
    const key = `${width}x${height}`;
    const cached = this.sizeBuffers.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const extent = (level: number): readonly [number, number] => [
      Math.max(1, width >> level),
      Math.max(1, height >> level)
    ];
    const data = new Uint32Array((BLOOM_PASS_SLOTS * UNIFORM_STRIDE) / 4);
    const writeSlot = (slot: number, slotWidth: number, slotHeight: number): void => {
      const base = (slot * UNIFORM_STRIDE) / 4;
      data[base] = slotWidth >>> 0;
      data[base + 1] = slotHeight >>> 0;
    };
    writeSlot(0, extent(1)[0], extent(1)[1]);
    for (let level = 2; level <= 5; level++) {
      writeSlot(level - 1, extent(level)[0], extent(level)[1]);
    }
    for (let level = 3; level >= 0; level--) {
      const slot = 5 + (3 - level);
      const targetLevel = level + 1;
      writeSlot(slot, extent(targetLevel)[0], extent(targetLevel)[1]);
    }
    const buffer = this.device.createBuffer({
      label: `Bloom/mip sizes ${key}`,
      size: BLOOM_PASS_SLOTS * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    if (this.sizeBuffers.size >= MAX_CACHED_EXTENTS) {
      const oldestKey = this.sizeBuffers.keys().next().value!;
      const evicted = this.sizeBuffers.get(oldestKey)!;
      this.sizeBuffers.delete(oldestKey);
      this.retiredSizeBuffers.push(evicted);
    }
    this.sizeBuffers.set(key, buffer);
    return buffer;
  }

  /** Produces half-resolution pre-exposed glow (`Bloom/up0`), or `null` when disabled.
   * Final upsample/composite is fused directly into SurfacePresentPass. */
  addToGraph(
    graph: FrameGraph,
    input: {
      scene: ResourceId;
      preExposure: ResourceId;
      width: number;
      height: number;
      enabled?: boolean;
    }
  ): ResourceId | null {
    if (input.enabled === false) {
      return null;
    }
    const baseWidth = input.width;
    const baseHeight = input.height;
    const levels: ResourceId[] = [];
    const extent = (level: number): readonly [number, number] => [
      Math.max(1, baseWidth >> level),
      Math.max(1, baseHeight >> level)
    ];
    const make = (node: PassBuilder, label: string, level: number): ResourceId =>
      node.create(label, {
        kind: "transient_texture",
        width: extent(level)[0],
        height: extent(level)[1],
        format: "rgba16float",
        domain: "output-full",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });

    let extract = -1;
    const first = graph.add(
      "Bloom/extract threshold",
      { width: extent(1)[0], height: extent(1)[1] },
      (data, res, ctx) => {
        const command = ctx.encoder as GPUCommandContext;
        const sizeBuffer = this.obtainSizeBuffer(baseWidth, baseHeight);
        const group = this.bindGroups.create(this.device, {
          layout: this.extractLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(res.get(input.scene)) },
            { binding: 1, resource: resolveTextureView(res.get(extract)) },
            { binding: 2, resource: { buffer: sizeBuffer, offset: 0, size: 16 } },
            { binding: 3, resource: { buffer: res.get(input.preExposure) as GPUBuffer } },
            { binding: 4, resource: this.sampler }
          ]
        });
        const pass = beginNativeComputePass(command, 167, { label: "Bloom/extract threshold" });
        pass.setPipeline(this.extractPipeline.requirePrepared());
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
        pass.end();
      }
    );
    extract = make(first, "Bloom/mip0", 1);
    first.read(input.scene);
    first.read(input.preExposure);
    levels.push(extract);

    for (let level = 2; level <= 5; level++) {
      const source = levels[level - 2]!;
      const slotOffset = (level - 1) * UNIFORM_STRIDE;
      let output = -1;
      const node = graph.add(
        `Bloom/downsample ${level - 1}`,
        { width: extent(level)[0], height: extent(level)[1] },
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const sizeBuffer = this.obtainSizeBuffer(baseWidth, baseHeight);
          const group = this.bindGroups.create(this.device, {
            layout: this.downLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(source)) },
              { binding: 1, resource: resolveTextureView(res.get(output)) },
              { binding: 2, resource: { buffer: sizeBuffer, offset: slotOffset, size: 16 } },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 168, {
            label: `Bloom/downsample ${level - 1}`
          });
          pass.setPipeline(this.downPipeline.requirePrepared());
          pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
          pass.end();
        }
      );
      output = make(node, `Bloom/mip${level - 1}`, level);
      node.read(source);
      levels.push(output);
    }

    for (let level = 3; level >= 0; level--) {
      const low = levels[level + 1]!;
      const high = levels[level]!;
      const targetLevel = level + 1;
      const slotOffset = (5 + (3 - level)) * UNIFORM_STRIDE;
      let output = -1;
      const node = graph.add(
        `Bloom/upsample ${level}`,
        { width: extent(targetLevel)[0], height: extent(targetLevel)[1] },
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const sizeBuffer = this.obtainSizeBuffer(baseWidth, baseHeight);
          const group = this.bindGroups.create(this.device, {
            layout: this.upLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(low)) },
              { binding: 1, resource: resolveTextureView(res.get(high)) },
              { binding: 2, resource: resolveTextureView(res.get(output)) },
              { binding: 3, resource: { buffer: sizeBuffer, offset: slotOffset, size: 16 } },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 169, {
            label: `Bloom/upsample ${level}`
          });
          pass.setPipeline(this.upPipeline.requirePrepared());
          pass.setBindGroup(1, group);
          pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
          pass.end();
        }
      );
      output = make(node, `Bloom/up${level}`, targetLevel);
      node.read(low);
      node.read(high);
      levels[level] = output;
    }

    return levels[0]!;
  }

  destroy(): void {
    for (const buffer of this.sizeBuffers.values()) {
      buffer.destroy();
    }
    this.sizeBuffers.clear();
    for (const buffer of this.retiredSizeBuffers) {
      buffer.destroy();
    }
    this.retiredSizeBuffers.length = 0;
    this.bindGroups.clear();
  }
}

export const BLOOM_WGSL = WGSL;
