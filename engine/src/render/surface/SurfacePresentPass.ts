import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupResourceCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { buildHdrDisplayLut, buildSdrDisplayLut, type SdrGradeOptions } from "./DisplayColorGrading.js";

const MAX_CACHED_PARAM_BUFFERS = 16;

/** Maps user sharpness in [0, 1] to FsrRcasCon attenuation strength. */
export function packPresentRcasStrength(sharpness: number): number {
  if (!Number.isFinite(sharpness) || sharpness < 0 || sharpness > 1) {
    throw new RangeError("Presentation RCAS sharpness must be within [0, 1]");
  }
  return Math.pow(2, -(2 - 2 * sharpness));
}

const PRESENT_COMMON_WGSL = /* wgsl */ `
struct PresentParams {
  output_size: vec2u,
  rcas_strength: f32,
  bloom_weight: f32,
}

@group(0) @binding(0) var surface_radiance: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: PresentParams;
@group(0) @binding(2) var<storage, read> adapted_exposure: array<f32>;
@group(0) @binding(3) var display_lut: texture_3d<f32>;
@group(0) @binding(4) var display_lut_sampler: sampler;
@group(0) @binding(5) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(6) var<uniform> display_exposure: f32;
@group(0) @binding(7) var bloom_glow: texture_2d<f32>;

fn linear_to_logc(x: f32) -> f32 {
  return 0.244161 * log2(5.555556 * max(0.0, x) + 0.047996) / log2(10.0) + 0.386036;
}

fn rcas_luma2(rgb: vec3f) -> f32 {
  return rgb.b * 0.5 + (rgb.r * 0.5 + rgb.g);
}

fn load_exposed_radiance(pixel: vec2i, max_coord: vec2i, scale: f32) -> vec3f {
  let clamped = clamp(pixel, vec2i(0), max_coord);
  let raw = textureLoad(surface_radiance, clamped, 0).rgb * scale;
  return select(vec3f(0.0), max(raw, vec3f(0.0)), all(abs(raw) <= vec3f(3.402823e38)));
}

fn resolve_terminal_scene(position_xy: vec2f) -> vec3f {
  let extent = textureDimensions(surface_radiance);
  let safe_out = max(params.output_size, vec2u(1u));
  let pixel = vec2i(min(vec2u(position_xy) * extent / safe_out, extent - vec2u(1u)));
  let max_coord = vec2i(extent) - vec2i(1);
  let exposure_scale = (adapted_exposure[0] / max(pre_exposure[0], 1e-6)) * display_exposure;
  var hdr = load_exposed_radiance(pixel, max_coord, exposure_scale);

  if (params.rcas_strength > 0.0) {
    let b = load_exposed_radiance(pixel + vec2i(0, -1), max_coord, exposure_scale);
    let d = load_exposed_radiance(pixel + vec2i(-1, 0), max_coord, exposure_scale);
    let e = hdr;
    let f = load_exposed_radiance(pixel + vec2i(1, 0), max_coord, exposure_scale);
    let h = load_exposed_radiance(pixel + vec2i(0, 1), max_coord, exposure_scale);

    let bl = rcas_luma2(b);
    let dl = rcas_luma2(d);
    let el = rcas_luma2(e);
    let fl = rcas_luma2(f);
    let hl = rcas_luma2(h);
    let luma_range = max(max(max(bl, dl), max(el, fl)), hl) - min(min(min(bl, dl), min(el, fl)), hl);
    let raw_noise = 0.25 * (bl + dl + fl + hl) - el;
    let noise_norm = select(0.0, clamp(abs(raw_noise) / luma_range, 0.0, 1.0), luma_range > 1e-6);
    let noise = -0.5 * noise_norm + 1.0;

    let bn = b / (vec3f(1.0) + b);
    let dn = d / (vec3f(1.0) + d);
    let fn_val = f / (vec3f(1.0) + f);
    let hn = h / (vec3f(1.0) + h);
    let ring_min = min(min(bn, dn), min(fn_val, hn));
    let ring_max = max(max(bn, dn), max(fn_val, hn));
    let hit_min = ring_min / max(4.0 * ring_max, vec3f(1e-6));
    let hit_max = (vec3f(1.0) - ring_max) / min(4.0 * ring_min - vec3f(4.0), vec3f(-1e-6));
    let ring_lobe = max(-hit_min, hit_max);
    var lobe = max(-0.1875, min(max(ring_lobe.r, max(ring_lobe.g, ring_lobe.b)), 0.0)) * params.rcas_strength;
    lobe *= noise;
    hdr = max(vec3f(0.0), (lobe * (b + d + f + h) + e) / max(4.0 * lobe + 1.0, 0.25));
  }

  if (params.bloom_weight > 0.0) {
    let uv = position_xy / vec2f(safe_out);
    let glow = textureSampleLevel(bloom_glow, display_lut_sampler, uv, 0.0).rgb;
    let safe_glow = select(vec3f(0.0), max(glow, vec3f(0.0)), all(abs(glow) <= vec3f(3.402823e38)));
    hdr += safe_glow * (params.bloom_weight * exposure_scale);
  }

  return hdr;
}

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  return vec4f(
    f32((index << 1u) & 2u) * 2.0 - 1.0,
    f32(index & 2u) * 2.0 - 1.0,
    0.0,
    1.0
  );
}
`;

export const SURFACE_PRESENT_WGSL = /* wgsl */ `
${PRESENT_COMMON_WGSL}

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let hdr = resolve_terminal_scene(position.xy);
  let encoded = clamp(
    vec3f(linear_to_logc(hdr.r), linear_to_logc(hdr.g), linear_to_logc(hdr.b)),
    vec3f(0.0),
    vec3f(1.0)
  );
  let lut_size = f32(textureDimensions(display_lut).x);
  let uvw = (encoded * (lut_size - 1.0) + vec3f(0.5)) / lut_size;
  return vec4f(textureSampleLevel(display_lut, display_lut_sampler, uvw, 0.0).rgb, 1.0);
}
`;

/** EEngine HDR specialization: static Filament grade and GT7 live in an extended
 * rgba16float LUT. The canvas receives linear Display-P3 with 250-nit units. */
export const SURFACE_PRESENT_HDR_WGSL = /* wgsl */ `
${PRESENT_COMMON_WGSL}

@fragment
fn fs_hdr(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let scene = resolve_terminal_scene(position.xy);
  let encoded = clamp(
    vec3f(linear_to_logc(scene.r), linear_to_logc(scene.g), linear_to_logc(scene.b)),
    vec3f(0.0),
    vec3f(1.0)
  );
  let lut_size = f32(textureDimensions(display_lut).x);
  let uvw = (encoded * (lut_size - 1.0) + vec3f(0.5)) / lut_size;
  return vec4f(textureSampleLevel(display_lut, display_lut_sampler, uvw, 0.0).rgb, 1.0);
}
`;

/** Debug views are authored in display-linear colors, so they must bypass the
 * scene exposure and display LUT used by the production radiance path. */
export const SURFACE_PRESENT_DEBUG_WGSL = /* wgsl */ `
@group(0) @binding(0) var debug_color: texture_2d<f32>;
@group(0) @binding(1) var<uniform> output_size: vec2u;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  return vec4f(
    f32((index << 1u) & 2u) * 2.0 - 1.0,
    f32(index & 2u) * 2.0 - 1.0,
    0.0,
    1.0
  );
}

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let extent = textureDimensions(debug_color);
  let pixel = min(vec2u(position.xy) * extent / max(output_size, vec2u(1u)), extent - vec2u(1u));
  return vec4f(clamp(textureLoad(debug_color, vec2i(pixel), 0).rgb, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

export interface SurfacePresentPostOptions {
  readonly bloomGlow?: ResourceId | null;
  readonly bloomWeight?: number;
  readonly rcasSharpness?: number | null;
}

/** Presents the completed Surface/TAA/FSR3 radiance; fuses optional RCAS + half-res Bloom. */
export class SurfacePresentPass {
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: PreparedRenderPipeline;
  private readonly debugLayout: GPUBindGroupLayout;
  private readonly debugPipeline: PreparedRenderPipeline;
  private overlayPipeline: PreparedRenderPipeline | null = null;
  private readonly lutTexture: GPUTexture;
  private readonly lutView: GPUTextureView;
  private readonly lutSampler: GPUSampler;
  private readonly zeroGlowTexture: GPUTexture;
  private readonly zeroGlowView: GPUTextureView;
  private readonly profile: "sdr" | "hdr";
  private toneMapping: "engine" | "neutral" | "aces" | "reinhard" = "engine";
  private readonly exposure: GPUBuffer;
  private exposureValue = 1;
  private readonly paramBuffers = new Map<string, GPUBuffer>();
  private readonly retiredParamBuffers: GPUBuffer[] = [];
  private readonly bindings = new GpuBindGroupResourceCache();
  private readonly debugBindings = new GpuBindGroupResourceCache();

  constructor(
    private readonly device: GPUDevice,
    private readonly format: GPUTextureFormat,
    profile: "sdr" | "hdr" = "sdr"
  ) {
    this.profile = profile;
    this.exposure = device.createBuffer({
      label: "Surface/present exposure",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(this.exposure, 0, new Float32Array([1, 0, 0, 0]));

    this.zeroGlowTexture = device.createTexture({
      label: "Surface/present zero bloom",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.zeroGlowView = this.zeroGlowTexture.createView();

    const lutSize = 32;
    this.lutTexture = device.createTexture({
      label: `Presentation/${profile} static display LUT`,
      size: [lutSize, lutSize, lutSize],
      dimension: "3d",
      format: profile === "hdr" ? "rgba16float" : "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const lut = profile === "hdr" ? buildHdrDisplayLut(lutSize) : buildSdrDisplayLut(lutSize);
    device.queue.writeTexture(
      { texture: this.lutTexture },
      lut,
      { bytesPerRow: lutSize * (profile === "hdr" ? 8 : 4), rowsPerImage: lutSize },
      { width: lutSize, height: lutSize, depthOrArrayLayers: lutSize }
    );
    this.lutView = this.lutTexture.createView({ dimension: "3d" });
    this.lutSampler = device.createSampler({
      label: "Presentation/SDR LUT linear",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge"
    });
    this.layout = device.createBindGroupLayout({
      label: "Surface/present layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform", minBindingSize: 16 } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "float", viewDimension: "3d" }
        },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } }
      ]
    });
    const module = device.createShaderModule({
      label: `Surface/present ${profile}`,
      code: profile === "hdr" ? SURFACE_PRESENT_HDR_WGSL : SURFACE_PRESENT_WGSL
    });
    this.pipeline = new PreparedRenderPipeline(device, {
      label: `Surface/present ${profile}`,
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: profile === "hdr" ? "fs_hdr" : "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list" }
    });
    this.debugLayout = device.createBindGroupLayout({
      label: "Surface/present debug layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform", minBindingSize: 8 } }
      ]
    });
    const debugModule = device.createShaderModule({
      label: "Surface/present debug",
      code: SURFACE_PRESENT_DEBUG_WGSL
    });
    this.debugPipeline = new PreparedRenderPipeline(device, {
      label: "Surface/present debug",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.debugLayout] }),
      vertex: { module: debugModule, entryPoint: "vs" },
      fragment: { module: debugModule, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list" }
    });
  }

  async preparePipelines(debug = false, overlay = false): Promise<void> {
    await Promise.all([
      (debug ? this.debugPipeline : this.pipeline).prepare(),
      ...(overlay ? [this.prepareOverlay().prepare()] : [])
    ]);
  }

  private prepareOverlay(): PreparedRenderPipeline {
    if (this.overlayPipeline !== null) {
      return this.overlayPipeline;
    }
    const overlayModule = this.device.createShaderModule({
      label: "Surface/diagnostic overlay",
      code: SURFACE_PRESENT_DEBUG_WGSL.replace(
        "vec3f(0.0), vec3f(1.0)), 1.0);",
        "vec3f(0.0), vec3f(1.0)), clamp(textureLoad(debug_color, vec2i(pixel), 0).a, 0.0, 1.0));"
      )
    });
    this.overlayPipeline = new PreparedRenderPipeline(this.device, {
      label: "Surface/diagnostic overlay",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.debugLayout] }),
      vertex: { module: overlayModule, entryPoint: "vs" },
      fragment: {
        module: overlayModule,
        entryPoint: "fs",
        targets: [
          {
            format: this.format,
            blend: {
              color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
              alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" }
            }
          }
        ]
      },
      primitive: { topology: "triangle-list" }
    });
    return this.overlayPipeline;
  }

  private obtainParamsBuffer(
    width: number,
    height: number,
    rcasStrength: number,
    bloomWeight: number
  ): GPUBuffer {
    const rcasBits = Math.fround(rcasStrength);
    const bloomBits = Math.fround(bloomWeight);
    const key = `${width}x${height}|${rcasBits}|${bloomBits}`;
    const existing = this.paramBuffers.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const raw = new ArrayBuffer(16);
    const u32 = new Uint32Array(raw);
    const f32 = new Float32Array(raw);
    u32[0] = width >>> 0;
    u32[1] = height >>> 0;
    f32[2] = rcasBits;
    f32[3] = bloomBits;
    const buffer = this.device.createBuffer({
      label: `Surface/present params ${key}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.device.queue.writeBuffer(buffer, 0, raw);
    if (this.paramBuffers.size >= MAX_CACHED_PARAM_BUFFERS) {
      const oldestKey = this.paramBuffers.keys().next().value!;
      const evicted = this.paramBuffers.get(oldestKey)!;
      this.paramBuffers.delete(oldestKey);
      this.retiredParamBuffers.push(evicted);
    }
    this.paramBuffers.set(key, buffer);
    return buffer;
  }

  setToneMapping(mode: "engine" | "neutral" | "aces" | "reinhard"): void {
    this.toneMapping = mode;
    this.uploadDisplayLut({ toneMapping: mode });
  }

  setExposure(value: number): void {
    if (!Number.isFinite(value) || value < 0 || value > 16) {
      throw new RangeError("Presentation exposure must be in [0, 16]");
    }
    if (value === this.exposureValue) {
      return;
    }
    this.exposureValue = value;
    this.device.queue.writeBuffer(this.exposure, 0, new Float32Array([value, 0, 0, 0]));
  }

  private uploadDisplayLut(options: SdrGradeOptions = {}): void {
    const size = 32;
    this.device.queue.writeTexture(
      { texture: this.lutTexture },
      this.profile === "hdr" ? buildHdrDisplayLut(size, options) : buildSdrDisplayLut(size, options),
      { bytesPerRow: size * (this.profile === "hdr" ? 8 : 4), rowsPerImage: size },
      { width: size, height: size, depthOrArrayLayers: size }
    );
  }

  /** Rebuild only when static color-grade parameters change. */
  setGrade(options: SdrGradeOptions): void {
    this.uploadDisplayLut({ ...options, toneMapping: this.toneMapping });
  }

  addToGraph(
    graph: FrameGraph,
    input: ResourceId,
    swapchain: ResourceId,
    exposure: ResourceId,
    preExposure: ResourceId,
    width: number,
    height: number,
    debug = false,
    toneMapping: "engine" | "neutral" | "aces" | "reinhard" = this.toneMapping,
    overlay?: ResourceId,
    postOptions?: SurfacePresentPostOptions
  ): ResourceId {
    if (toneMapping !== this.toneMapping) {
      this.setToneMapping(toneMapping);
    }
    const hasGlow = !debug && postOptions?.bloomGlow !== undefined && postOptions.bloomGlow !== null;
    const bloomGlowId = hasGlow ? postOptions!.bloomGlow! : null;
    const bloomWeight = hasGlow ? (postOptions?.bloomWeight ?? 0.1) : 0.0;
    const rcasStrength =
      !debug && postOptions?.rcasSharpness !== undefined && postOptions.rcasSharpness !== null
        ? packPresentRcasStrength(postOptions.rcasSharpness)
        : 0.0;

    const present = graph.add(
      debug ? "Surface/present debug color" : "Surface/present radiance",
      {},
      (_data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const paramsBuffer = this.obtainParamsBuffer(width, height, rcasStrength, bloomWeight);
        const entries: GPUBindGroupEntry[] = debug
          ? [
              { binding: 0, resource: resolveTextureView(resources.get(input)) },
              { binding: 1, resource: { buffer: paramsBuffer } }
            ]
          : [
              { binding: 0, resource: resolveTextureView(resources.get(input)) },
              { binding: 1, resource: { buffer: paramsBuffer } },
              { binding: 2, resource: { buffer: resources.get(exposure) as GPUBuffer } },
              { binding: 3, resource: this.lutView },
              { binding: 4, resource: this.lutSampler },
              { binding: 5, resource: { buffer: resources.get(preExposure) as GPUBuffer } },
              { binding: 6, resource: { buffer: this.exposure } },
              {
                binding: 7,
                resource:
                  bloomGlowId !== null
                    ? resolveTextureView(resources.get(bloomGlowId))
                    : this.zeroGlowView
              }
            ];
        const layout = debug ? this.debugLayout : this.layout;
        const bind = (debug ? this.debugBindings : this.bindings).obtain(
          entries.map((entry) => entry.resource),
          () => this.device.createBindGroup({ layout, entries })
        );
        const pass = beginNativeRenderPass(command, 190, {
          label: debug ? "Surface/present debug color" : "Surface/present radiance",
          colorAttachments: [
            {
              view: resolveTextureView(resources.get(swapchain)),
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 1 }
            }
          ]
        });
        pass.setPipeline((debug ? this.debugPipeline : this.pipeline).requirePrepared());
        pass.setBindGroup(0, bind);
        pass.draw(3);
        if (overlay !== undefined) {
          const overlayEntries: GPUBindGroupEntry[] = [
            { binding: 0, resource: resolveTextureView(resources.get(overlay)) },
            { binding: 1, resource: { buffer: paramsBuffer } }
          ];
          const overlayBind = this.debugBindings.obtain(
            overlayEntries.map((entry) => entry.resource),
            () => this.device.createBindGroup({ layout: this.debugLayout, entries: overlayEntries })
          );
          pass.setPipeline(this.overlayPipeline!.requirePrepared());
          pass.setBindGroup(0, overlayBind);
          pass.draw(3);
        }
        pass.end();
      }
    );
    present.read(input);
    if (bloomGlowId !== null) {
      present.read(bloomGlowId);
    }
    if (overlay !== undefined) {
      present.read(overlay);
    }
    if (!debug) {
      present.read(exposure);
      present.read(preExposure);
    }
    present.write(swapchain);
    return swapchain;
  }

  destroy(): void {
    this.lutTexture.destroy();
    this.zeroGlowTexture.destroy();
    this.exposure.destroy();
    for (const buffer of this.paramBuffers.values()) {
      buffer.destroy();
    }
    this.paramBuffers.clear();
    for (const buffer of this.retiredParamBuffers) {
      buffer.destroy();
    }
    this.retiredParamBuffers.length = 0;
    this.bindings.clear();
    this.debugBindings.clear();
  }
}
