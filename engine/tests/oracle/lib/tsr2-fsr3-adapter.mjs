// Validation-only T-SR2 adapter fixture (M6 §4.1 V6).
// Bridges EEngine's production Rec.2020 + factorized SeedView + inlineClassify + optional optical virtual MV
// ABI to Fsr3UpscalerRuntime strictly inside the test/oracle harness for same-input quantitative T-SR2
// benchmarking (`NativeTaaRuntime` vs `Fsr3UpscalerRuntime`). NEVER imported by production `engine/src/`.
import {
  NATIVE_TEMPORAL_HASHED_COVERAGE_BIT,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl,
} from "../../../.test-dist/gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../../.test-dist/gpu/GpuInstanceAbi.js";
import { LINEAR_REC2020_TO_REC709_WGSL } from "../../../.test-dist/shaders/working_color.js";

/**
 * Single-pass compute bridge converting production Rec.2020 HDR + factorized SeedView + r32uint identity
 * into FSR3's expected linear Rec.709 color + dense RGBA32F motion + RGBA8UNORM classified reactive/validity masks.
 * WebGPU Core compliant: 3 write storage textures (<= 4), 6 sampled textures (<= 16), 2 storage buffers (<= 8).
 */
export const TSR2_FSR3_ADAPTER_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
${LINEAR_REC2020_TO_REC709_WGSL}

struct AdapterParams {
  has_virtual_motion: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var color_rec2020: texture_2d<f32>;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var dynamic_velocity: texture_2d<u32>;
@group(0) @binding(3) var response: texture_2d<f32>;
@group(0) @binding(4) var identity: texture_2d<u32>;
@group(0) @binding(5) var previous_identity: texture_2d<u32>;
@group(0) @binding(6) var virtual_motion: texture_2d<f32>;
@group(0) @binding(7) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(8) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(9) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(10) var<uniform> adapter_params: AdapterParams;
@group(0) @binding(11) var out_color_rec709: texture_storage_2d<rgba16float, write>;
@group(0) @binding(12) var out_dense_motion: texture_storage_2d<rg32uint, write>;
@group(0) @binding(13) var out_classified: texture_storage_2d<rgba8unorm, write>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "dynamic_velocity",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances",
})}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(color_rec2020);
  if (any(id.xy >= size)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let raw2020 = textureLoad(color_rec2020, pixel, 0);
  let rec709 = max(eengine_linear_rec2020_to_rec709(raw2020.rgb), vec3f(0.0));
  textureStore(out_color_rec709, pixel, vec4f(rec709, raw2020.a));

  let depth = textureLoad(scene_depth, pixel, 0);
  let curr_id = textureLoad(identity, pixel, 0).x;
  let reproj = temporal_reproject_pixel(id.xy, depth, curr_id);
  let current_response = textureLoad(response, pixel, 0);
  let valid = current_response.y > 0.5 && reproj.valid;
  var motion_uv = reproj.motion;
  var reactive = current_response.x;

  if (adapter_params.has_virtual_motion != 0u) {
    let vm_size = textureDimensions(virtual_motion);
    let vm_px = clamp(
      vec2i(vec2u(id.xy) * vm_size / max(size, vec2u(1u))),
      vec2i(0),
      vec2i(vm_size) - vec2i(1)
    );
    let vm = textureLoad(virtual_motion, vm_px, 0);
    if (vm.z > 0.05) {
      motion_uv = mix(motion_uv, vm.xy, clamp(vm.z, 0.0, 1.0));
    }
    reactive = max(reactive, clamp(vm.w, 0.0, 1.0));
  }

  var bits = u32(round(current_response.w * 255.0));
  if (!valid) {
    bits |= 16u;
  }
  var hard = false;
  if (valid) {
    let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(size) - motion_uv;
    let prev_pixel = clamp(vec2i(uv * vec2f(size)), vec2i(0), vec2i(size) - 1);
    let prev_id = textureLoad(previous_identity, prev_pixel, 0).x;
    let current = temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z);
    let previous = temporal_identity_expand(prev_id, seed_view.rev_control.y, seed_view.rev_control.z);
    hard = previous.x == current.x && (previous.y != current.y ||
      (previous.w == current.w && previous.z != current.z));
    if (previous.x != current.x) { bits |= 1u; }
    if (previous.y != current.y) { bits |= 2u; }
    if (previous.z != current.z) { bits |= 4u; }
    if (previous.w != current.w) { bits |= 8u; }
  }
  if (current_response.z > 0.25 && current_response.z < 0.75) {
    bits |= ${NATIVE_TEMPORAL_HASHED_COVERAGE_BIT}u;
  }
  textureStore(out_dense_motion, pixel, vec4u(pack_temporal_seed(motion_uv, depth), 0u, 0u));
  textureStore(
    out_classified,
    pixel,
    vec4f(clamp(reactive, 0.0, 1.0), select(0.0, 1.0, valid), select(0.0, 1.0, hard), f32(bits) / 255.0)
  );
}
`;

export class Tsr2Fsr3ValidationAdapter {
  constructor(device) {
    this.device = device;
    this.layout = device.createBindGroupLayout({
      label: "T-SR2/FSR3 validation adapter layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 384 } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 10, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 16 } },
        { binding: 11, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 12, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rg32uint", access: "write-only" } },
        { binding: 13, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } },
      ],
    });
    this.pipeline = null;
    this.paramsBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.dummyVm = device.createTexture({
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.owned = [this.paramsBuf, this.dummyVm];
    this.targets = null;
  }

  async prepare() {
    if (this.pipeline) return;
    this.pipeline = await this.device.createComputePipelineAsync({
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: {
        module: this.device.createShaderModule({ code: TSR2_FSR3_ADAPTER_WGSL }),
        entryPoint: "main",
      },
    });
  }

  ensureTargets(width, height) {
    if (this.targets && this.targets.width === width && this.targets.height === height) {
      return this.targets;
    }
    if (this.targets) {
      this.targets.colorRec709.destroy();
      this.targets.denseMotion.destroy();
      this.targets.classified.destroy();
    }
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;
    this.targets = {
      width,
      height,
      colorRec709: this.device.createTexture({ size: [width, height], format: "rgba16float", usage }),
      denseMotion: this.device.createTexture({ size: [width, height], format: "rg32uint", usage }),
      classified: this.device.createTexture({ size: [width, height], format: "rgba8unorm", usage }),
    };
    return this.targets;
  }

  encode(encoder, inputs) {
    const targets = this.ensureTargets(inputs.width, inputs.height);
    const hasVm = inputs.virtualMotion ? 1 : 0;
    this.device.queue.writeBuffer(this.paramsBuf, 0, new Uint32Array([hasVm, 0, 0, 0]));
    const bg = this.device.createBindGroup({
      layout: this.layout,
      entries: [
        { binding: 0, resource: inputs.colorRec2020.createView() },
        { binding: 1, resource: inputs.depth.createView() },
        { binding: 2, resource: inputs.seedPacked.createView() },
        { binding: 3, resource: inputs.response.createView() },
        { binding: 4, resource: inputs.identity.createView() },
        { binding: 5, resource: inputs.previousIdentity.createView() },
        { binding: 6, resource: (inputs.virtualMotion ?? this.dummyVm).createView() },
        { binding: 7, resource: { buffer: inputs.seedView } },
        { binding: 8, resource: { buffer: inputs.instanceRevs } },
        { binding: 9, resource: { buffer: inputs.sourceInstances } },
        { binding: 10, resource: { buffer: this.paramsBuf } },
        { binding: 11, resource: targets.colorRec709.createView() },
        { binding: 12, resource: targets.denseMotion.createView() },
        { binding: 13, resource: targets.classified.createView() },
      ],
    });
    const pass = encoder.beginComputePass({ label: "T-SR2/FSR3 validation adapter" });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(inputs.width / 8), Math.ceil(inputs.height / 8));
    pass.end();
    return targets;
  }

  destroy() {
    if (this.targets) {
      this.targets.colorRec709.destroy();
      this.targets.denseMotion.destroy();
      this.targets.classified.destroy();
      this.targets = null;
    }
    for (const r of this.owned) r.destroy();
    this.owned.length = 0;
  }
}
