import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../../gpu/PreparedPipeline.js";
import { GpuBindGroupCache } from "../../../gpu/GpuBindGroupResourceCache.js";
import type { FrameGraph } from "../../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import { resolveTextureView } from "../../RenderTargetViews.js";
import { FSR3_UPSCALER_CONSTANTS_WGSL } from "./Fsr3UpscalerConstants.js";
import { NATIVE_TEMPORAL_HASHED_COVERAGE_BIT } from "../../../gpu/FinalPixelAbi.js";

// Local FSR integration, informed by Epic's foliage-only thin geometry coverage
// analysis. This is not a port of proprietary TSR shaders. The complete local
// profile is: Bernoulli coverage EMA, neighbourhood statistical reset, depth/
// motion/material/overlay rejection, gated spatial diffusion, then the existing
// FSR history rectification consumer. No unrelated surface is allowed to relax.
export const FSR3_FOLIAGE_MEASURE_WGSL = /* wgsl */ `
${FSR3_UPSCALER_CONSTANTS_WGSL}
@group(0) @binding(0) var temporal_mask: texture_2d<f32>;
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var motion: texture_2d<f32>;
@group(0) @binding(3) var previous_state: texture_2d<f32>;
@group(0) @binding(4) var luma: texture_2d<f32>;
@group(0) @binding(5) var transparent_receiver: texture_2d<f32>;
@group(0) @binding(6) var transparency: texture_2d<f32>;
@group(0) @binding(7) var linear_clamp: sampler;
@group(0) @binding(8) var<uniform> constants: Fsr3Constants;
@group(0) @binding(9) var current_state: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var raw_confidence: texture_storage_2d<r8unorm, write>;

fn foliage_sample(mask: vec4f) -> f32 {
  return select(0.0, 1.0, (u32(round(mask.w * 255.0)) & ${NATIVE_TEMPORAL_HASHED_COVERAGE_BIT}u) != 0u);
}
fn inside(uv: vec2f) -> bool {
  return all(uv >= vec2f(0.0)) && all(uv < vec2f(1.0));
}
fn meters(z: f32) -> f32 {
  return constants.device_to_view_depth.y / (z - constants.device_to_view_depth.x) *
    constants.view_space_to_meters_factor;
}
fn store_empty(pixel: vec2i) {
  textureStore(current_state, pixel, vec4f(0.0));
  textureStore(raw_confidence, pixel, vec4f(0.0));
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let pixel = vec2i(id.xy);
  if (any(pixel >= constants.render_size)) {
    return;
  }
  let facts = textureLoad(temporal_mask, pixel, 0);
  let foreground = textureLoad(transparent_receiver, pixel, 0);
  // A foreground OIT receiver suppresses relaxation even for a fully opaque
  // overlay, where C*(1-C) would be zero. Hard invalidity is never overridden.
  let overlay = abs(foreground.w) > 0.0 && foreground.z > textureLoad(depth, pixel, 0);
  if (facts.y < 0.5 || facts.z > 0.5 || overlay ||
      textureLoad(transparency, pixel, 0).x > 0.05) {
    store_empty(pixel);
    return;
  }
  var coverage = 0.0;
  var nearest_leaf = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let p = clamp(pixel + vec2i(x, y), vec2i(0), constants.render_size - vec2i(1));
      let sample = foliage_sample(textureLoad(temporal_mask, p, 0));
      coverage += sample;
      if (sample > 0.0) {
        nearest_leaf = max(nearest_leaf, textureLoad(depth, p, 0));
      }
    }
  }
  if (nearest_leaf <= 0.0 || coverage >= 9.0 ||
      textureLoad(depth, pixel, 0) > nearest_leaf * 1.02) {
    store_empty(pixel);
    return;
  }
  let local_coverage = coverage / 9.0;
  let sample = foliage_sample(facts);
  let leaf_depth = min(meters(nearest_leaf), 65504.0);
  var local_luma = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let p = clamp(pixel + vec2i(x, y), vec2i(0), constants.render_size - vec2i(1));
      local_luma += textureLoad(luma, p, 0).x / 9.0;
    }
  }
  let velocity = textureLoad(motion, pixel, 0).xy;
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(constants.render_size);
  // Coverage history is stored on the jittered raster grid. Dilated motion is
  // unjittered, so transform the sampling grid explicitly before reprojection.
  let previous_uv = uv + velocity - constants.jitter_offset / vec2f(constants.render_size) +
    constants.previous_jitter_offset / vec2f(constants.previous_render_size);
  var old = vec4f(sample, local_coverage, leaf_depth, local_luma);
  var valid = constants.frame_index > 0.0 && inside(previous_uv);
  if (valid) {
    let history_uv = clamp(previous_uv * vec2f(constants.previous_render_size), vec2f(0.5),
      vec2f(constants.previous_render_size) - vec2f(0.5)) / vec2f(textureDimensions(previous_state));
    old = textureSampleLevel(previous_state, linear_clamp, history_uv, 0.0);
    old.w *= constants.delta_pre_exposure;
    valid = old.z > 0.0 && abs(old.z - leaf_depth) < max(0.02, leaf_depth * 0.02);
  }
  // Variance of a nine-sample Bernoulli mean plus the variance of an EMA.
  // The 1/144 floor prevents a p=0/1 history from declaring every first new
  // sample a scene change. A 3-sigma event resets, rather than retaining ghosts.
  let variance = max(1.0 / 144.0, old.y * (1.0 - old.y) * (1.0 / 9.0 + 0.125 / 1.875));
  valid = valid && abs(local_coverage - old.y) <= 3.0 * sqrt(variance);
  let relative_luma_change = abs(local_luma - old.w) / max(0.02, max(local_luma, old.w));
  valid = valid && relative_luma_change < 0.75;
  if (!valid) {
    old = vec4f(sample, local_coverage, leaf_depth, local_luma);
  }
  let mean = mix(old.x, sample, 0.125);
  let local_mean = mix(old.y, local_coverage, 0.125);
  textureStore(current_state, pixel,
    vec4f(mean, local_mean, leaf_depth, mix(old.w, local_luma, 0.125)));
  let motion_weight = 1.0 - clamp(length(velocity * vec2f(constants.render_size)) / 2.0, 0.0, 1.0);
  let lighting_weight = 1.0 - clamp(relative_luma_change / 0.75, 0.0, 1.0);
  // The rectifier consumes a neighbourhood, so retain both the pixel's temporal
  // coverage and the cluster's partial coverage. A solid leaf next to a hole
  // otherwise receives no confidence after jittered reprojection.
  let partial = max(4.0 * mean * (1.0 - mean), 4.0 * local_mean * (1.0 - local_mean));
  let confidence = select(0.0, partial * motion_weight * lighting_weight, valid);
  textureStore(raw_confidence, pixel, vec4f(confidence));
}
`;

export const FSR3_FOLIAGE_DIFFUSE_WGSL = /* wgsl */ `
${FSR3_UPSCALER_CONSTANTS_WGSL}
@group(0) @binding(0) var state: texture_2d<f32>;
@group(0) @binding(1) var confidence: texture_2d<f32>;
@group(0) @binding(2) var masks: texture_2d<f32>;
@group(0) @binding(3) var<uniform> constants: Fsr3Constants;
@group(0) @binding(4) var relaxation: texture_storage_2d<r8unorm, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let pixel = vec2i(id.xy);
  if (any(pixel >= constants.render_size)) {
    return;
  }
  let center = textureLoad(state, pixel, 0);
  var result = 0.0;
  if (center.z > 0.0) {
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let p = clamp(pixel + vec2i(x, y), vec2i(0), constants.render_size - vec2i(1));
        let other = textureLoad(state, p, 0);
        if (other.z > 0.0 && abs(other.z - center.z) <= max(0.02, center.z * 0.02)) {
          let spatial = select(0.75, 1.0, x == 0 && y == 0);
          result = max(result, textureLoad(confidence, p, 0).x * spatial);
        }
      }
    }
  }
  let reactive = textureLoad(masks, pixel, 0);
  // Preserve actual FSR shading, reactivity and disocclusion rejection.
  result *= 1.0 - max(reactive.x, max(reactive.y, reactive.z));
  textureStore(relaxation, pixel, vec4f(result));
}
`;

interface FoliageInput {
  mask: ResourceId;
  depth: ResourceId;
  motion: ResourceId;
  luma: ResourceId;
  receiver: ResourceId;
  transparency: ResourceId;
  previous: ResourceId;
  current: ResourceId;
  reactive: ResourceId;
  constants: ResourceId;
  width: number;
  height: number;
}

export class Fsr3FoliagePass {
  private readonly groups = new GpuBindGroupCache();
  private readonly measureLayout: GPUBindGroupLayout;
  private readonly diffuseLayout: GPUBindGroupLayout;
  private readonly measure: PreparedComputePipeline;
  private readonly diffuse: PreparedComputePipeline;
  private readonly sampler: GPUSampler;

  constructor(private readonly device: GPUDevice) {
    const sampled = (
      binding: number,
      sampleType: GPUTextureSampleType = "float"
    ): GPUBindGroupLayoutEntry => ({ binding, visibility: GPUShaderStage.COMPUTE, texture: { sampleType } });
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "uniform" }
    });
    const storage = (binding: number, format: GPUTextureFormat): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format }
    });
    this.measureLayout = device.createBindGroupLayout({
      entries: [
        sampled(0),
        sampled(1, "depth"),
        sampled(2),
        sampled(3),
        sampled(4),
        sampled(5, "unfilterable-float"),
        sampled(6),
        { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
        uniform(8),
        storage(9, "rgba16float"),
        storage(10, "r8unorm")
      ]
    });
    this.diffuseLayout = device.createBindGroupLayout({
      entries: [sampled(0), sampled(1), sampled(2), uniform(3), storage(4, "r8unorm")]
    });
    const pipeline = (label: string, code: string, layout: GPUBindGroupLayout) =>
      new PreparedComputePipeline(device, {
        label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module: device.createShaderModule({ label, code }), entryPoint: "main" }
      });
    this.measure = pipeline("FSR3/Foliage coverage", FSR3_FOLIAGE_MEASURE_WGSL, this.measureLayout);
    this.diffuse = pipeline("FSR3/Foliage gated relaxation", FSR3_FOLIAGE_DIFFUSE_WGSL, this.diffuseLayout);
    this.sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
  }

  async preparePipelines(): Promise<void> {
    await Promise.all([this.measure.prepare(), this.diffuse.prepare()]);
  }

  addToGraph(graph: FrameGraph, input: FoliageInput): ResourceId {
    const measure = graph.add("FSR3/Foliage coverage", input, (data, resources, context) => {
      const entries: GPUBindGroupEntry[] = [
        data.mask,
        data.depth,
        data.motion,
        data.previous,
        data.luma,
        data.receiver,
        data.transparency
      ].map((resource, binding) => ({ binding, resource: resolveTextureView(resources.get(resource)) }));
      entries.push(
        { binding: 7, resource: this.sampler },
        { binding: 8, resource: { buffer: resources.get(data.constants) as GPUBuffer } },
        { binding: 9, resource: resolveTextureView(resources.get(current)) },
        { binding: 10, resource: resolveTextureView(resources.get(raw)) }
      );
      const pass = beginNativeComputePass(context.encoder as GPUCommandContext, 297, {
        label: "FSR3/Foliage coverage"
      });
      pass.setPipeline(this.measure.requirePrepared());
      pass.setBindGroup(0, this.groups.create(this.device, { layout: this.measureLayout, entries }));
      pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
      pass.end();
    });
    for (const resource of [
      input.mask,
      input.depth,
      input.motion,
      input.previous,
      input.luma,
      input.receiver,
      input.transparency,
      input.constants
    ]) {
      measure.read(resource);
    }
    const current = measure.write(input.current);
    const raw = measure.create("FSR3/foliage raw confidence", {
      kind: "transient_texture",
      width: input.width,
      height: input.height,
      format: "r8unorm",
      domain: "internal-full",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    const diffuse = graph.add("FSR3/Foliage gated relaxation", input, (data, resources, context) => {
      const group = this.groups.create(this.device, {
        layout: this.diffuseLayout,
        entries: [
          { binding: 0, resource: resolveTextureView(resources.get(current)) },
          { binding: 1, resource: resolveTextureView(resources.get(raw)) },
          { binding: 2, resource: resolveTextureView(resources.get(data.reactive)) },
          { binding: 3, resource: { buffer: resources.get(data.constants) as GPUBuffer } },
          { binding: 4, resource: resolveTextureView(resources.get(output)) }
        ]
      });
      const pass = beginNativeComputePass(context.encoder as GPUCommandContext, 298, {
        label: "FSR3/Foliage gated relaxation"
      });
      pass.setPipeline(this.diffuse.requirePrepared());
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
      pass.end();
    });
    for (const resource of [current, raw, input.reactive, input.constants]) {
      diffuse.read(resource);
    }
    const output = diffuse.create("FSR3/foliage relaxation", {
      kind: "transient_texture",
      width: input.width,
      height: input.height,
      format: "r8unorm",
      domain: "internal-full",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    // FrameGraph owns both scratch textures; the runtime owns only history.
    return output;
  }
}
