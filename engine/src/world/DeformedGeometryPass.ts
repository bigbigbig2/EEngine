/**
 * Production GPU-Deformed Geometry Rasterizer (Stage 2 Closure — Dynamic Deformation & StandardMaterial Loop).
 *
 * Consumes `DeformedFrameProduct` produced by `DeformationComputePass` directly in world space,
 * sampling authored `StandardMaterial` textures (`texture_albedo` + `alpha_cutoff`, `texture_normal` +
 * tangent space, `texture_orm`, `texture_occlusion`, `texture_emissive`) while strictly respecting
 * ALL WebGPU Core limits (`maxColorAttachmentBytesPerSample <= 32 B`, `maxStorageBuffersPerShaderStage <= 8`,
 * `0` Fragment UAVs -> 100% Hardware Early-Z on opaque primary visibility):
 *   1. `encodePrimaryMrt`:
 *      - Pass 1A (`PrimaryMRT`, `28 B/sample <= 32 B`, `depthWriteEnabled: true`, `0` Fragment UAVs):
 *        writes `RT0` (`rgba8unorm`), `RT1` (`rgba8unorm` via canonical `deferred_encode_base_roughness`),
 *        `RT2` (`rg32uint` via `SURFACE_OCT16_CODEC_WGSL` + `OPENPBR_FRESNEL_PRIMITIVES_WGSL`),
 *        `identity` (`r32uint` = `NATIVE_TEMPORAL_DEFORMED_SENTINEL`), and Reverse-Z `depth32float`.
 *      - Pass 1B (`MotionVectors`, `8 B/sample <= 32 B`, `depthCompare: "equal"`, `depthWriteEnabled: false`,
 *        `0` Fragment UAVs): writes exact per-vertex `rg32uint` `dynamicVelocity` (`TEMPORAL_SEED_CODEC_WGSL`)
 *        for surviving visible deformed pixels.
 *   2. `encodeEmissiveAdditive` (optional, 0 passes when no deformed draw has emissive):
 *      - Depth-equal (`depthCompare: "equal"`, `depthWriteEnabled: false`) additive pass onto `nativeHdr`
 *        (`rgba16float`, `8 B/sample <= 32 B`, `0` Fragment UAVs) multiplying authored emissive by `preExposure`.
 *   3. `encodeShadowDepth`: Reverse-Z raster pass (`1 <= 8` Core-8 storage buffer, `0` UAVs) drawing live
 *      opaque and alpha-tested deformed shadow casters into the shared 4096x4096 `UnifiedShadowSystem` depth atlas.
 *
 * Strictly lazy: allocates 0 bytes and compiles 0 pipelines on scenes without deformed geometry.
 */

import {
  NATIVE_TEMPORAL_DEFORMED_SENTINEL,
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_FORMAT,
  TEMPORAL_SEED_CODEC_WGSL
} from "../gpu/FinalPixelAbi.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../gpu/ResourceAccounting.js";
import {
  bindProductionPipelineObject,
  noteProductionPipelineExecuted,
  recordProductionPipelineAudit
} from "../gpu/RuntimePipelineAudit.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import { assertFragmentShaderEarlyZCompliant } from "../primitives/PrimaryVisibilityAndFeedback.js";
import {
  OPENPBR_FRESNEL_PRIMITIVES_WGSL,
  SURFACE_OCT16_CODEC_WGSL
} from "../primitives/SurfaceInteraction.js";
import {
  DEFERRED_OCT_CODEC_WGSL,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_VALID,
  OPAQUE_DEFERRED_FRAME_TAG_MASK,
  OPAQUE_DEFERRED_FRAME_TAG_SHIFT,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_FORMAT
} from "../shaders/deferred_surface_read.js";
import type { Sampler2DLike, Texture, TextureImage } from "../texture/Texture.js";
import { TextureFilterType } from "../texture/TextureFilterType.js";
import { assertCore8StorageBudget } from "./Core8WorldAbi.js";
import type { DeformedFrameProduct, DeformedInstanceDraw } from "./DeformationComputePass.js";

const PRIMARY_PARAMS_BYTES = 288;
const PRIMARY_UNIFORM_SLOT_STRIDE = 512; // Multiple of 256 B WebGPU minUniformBufferOffsetAlignment
const SHADOW_PARAMS_BYTES = 112;
const SHADOW_UNIFORM_SLOT_STRIDE = 256;
const INITIAL_DRAW_UNIFORM_SLOTS = 128;

export interface DeformedPrimaryMrtInput {
  readonly deformed: DeformedFrameProduct;
  readonly viewProjection: ArrayLike<number>;
  readonly previousViewProjection: ArrayLike<number>;
  readonly previousView: ArrayLike<number>;
  readonly frameIndex: number;
  readonly hasPreviousCamera: boolean;
  readonly width: number;
  readonly height: number;
  readonly depthView: GPUTextureView;
  readonly rt0View: GPUTextureView;
  readonly rt1View: GPUTextureView;
  readonly rt2View: GPUTextureView;
  readonly identityView: GPUTextureView;
  readonly dynamicVelocityView: GPUTextureView;
}

export interface DeformedEmissiveInput {
  readonly deformed: DeformedFrameProduct;
  readonly viewProjection: ArrayLike<number>;
  readonly preExposureBuffer?: GPUBuffer;
  readonly preExposureMultiplier?: number;
  readonly width: number;
  readonly height: number;
  readonly depthView: GPUTextureView;
  readonly hdrTargetView: GPUTextureView;
}

export interface DeformedShadowViewSpec {
  readonly rect: { readonly ox: number; readonly oy: number; readonly size: number };
  readonly scissor?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  readonly viewProj: ArrayLike<number>;
  readonly viewProjOffset: number;
}

interface CachedMaterialTexture {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly handle?: ResourceHandle;
}

const DEFORMED_PRIMARY_SHARED_HEADER_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${OPENPBR_FRESNEL_PRIMITIVES_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

struct DeformedPrimaryParams {
  view_proj: mat4x4f,
  prev_view_proj: mat4x4f,
  prev_view: mat4x4f,
  base_color_alpha: vec4f,      // rgb=linear baseColorFactor, a=alphaFactor
  metal_rough_ior_ao: vec4f,    // x=metallicFactor, y=roughnessFactor, z=ior, w=aoStrength
  material_extra: vec4f,        // x=normalScale, y=alphaCutoff, z=hasNormalTex, w=hasOrmTex
  emissive_preexp: vec4f,       // rgb=emissiveFactor, w=preExposureScale
  uv_offset_scale: vec4f,       // xy=uvOffset, zw=uvScale
  draw_info: vec4u,             // x=vertexOffset, y=frameTag, z=prevValid, w=hasOccTex | (usePreExpBuf << 1)
}

@group(0) @binding(0) var<uniform> params: DeformedPrimaryParams;
@group(0) @binding(1) var<storage, read> curr_vertices: array<vec4f>;
@group(0) @binding(2) var<storage, read> prev_vertices: array<vec4f>;
@group(0) @binding(3) var mat_sampler: sampler;
@group(0) @binding(4) var albedo_tex: texture_2d<f32>;
@group(0) @binding(5) var normal_tex: texture_2d<f32>;
@group(0) @binding(6) var orm_tex: texture_2d<f32>;
@group(0) @binding(7) var occlusion_tex: texture_2d<f32>;
@group(0) @binding(8) var emissive_tex: texture_2d<f32>;

struct VsOut {
  @builtin(position) clip_pos: vec4f,
  @location(0) world_normal: vec3f,
  @location(1) world_tangent_sign: vec4f,
  @location(2) uv0: vec2f,
  @location(3) curr_clip: vec4f,
  @location(4) prev_clip: vec4f,
  @location(5) prev_view_depth: f32,
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  let idx = (params.draw_info.x + vid) * 3u;
  let curr_v0 = curr_vertices[idx + 0u];
  let curr_v1 = curr_vertices[idx + 1u];
  let curr_v2 = curr_vertices[idx + 2u];
  let curr_pos = curr_v0.xyz;
  let curr_nrm = curr_v1.xyz;
  let uv0 = vec2f(curr_v0.w, curr_v1.w);
  let prev_pos = select(curr_pos, prev_vertices[idx + 0u].xyz, params.draw_info.z != 0u);

  let curr_clip = params.view_proj * vec4f(curr_pos, 1.0);
  let prev_clip = params.prev_view_proj * vec4f(prev_pos, 1.0);
  let prev_v = params.prev_view * vec4f(prev_pos, 1.0);
  return VsOut(curr_clip, curr_nrm, curr_v2, uv0, curr_clip, prev_clip, max(-prev_v.z, 0.0));
}

struct FsMrtOut {
  @location(0) rt0: vec4f,
  @location(1) rt1: vec4f,
  @location(2) rt2: vec2u,
  @location(3) identity: u32,
}

fn transform_deformed_uv(uv: vec2f) -> vec2f {
  return uv * params.uv_offset_scale.zw + params.uv_offset_scale.xy;
}

fn evaluate_deformed_primary_mrt(
  input: VsOut,
  front_facing: bool,
  albedo_sample: vec4f,
  uv: vec2f
) -> FsMrtOut {
  let n_len = length(input.world_normal);
  var geom_n = select(vec3f(0.0, 1.0, 0.0), input.world_normal / n_len, n_len > 1.0e-6);
  if (!front_facing) {
    geom_n = -geom_n;
  }

  let n_tex_raw = textureSample(normal_tex, mat_sampler, uv).xyz * 2.0 - vec3f(1.0);
  var shading_n = geom_n;
  if (params.material_extra.z > 0.5) {
    let t_raw = input.world_tangent_sign.xyz;
    let t_ortho = t_raw - geom_n * dot(geom_n, t_raw);
    let t_len = length(t_ortho);
    if (t_len > 1.0e-6) {
      let t_dir = t_ortho / t_len;
      let b_sign = select(-1.0, 1.0, input.world_tangent_sign.w >= 0.0) * select(-1.0, 1.0, front_facing);
      let b_dir = cross(geom_n, t_dir) * b_sign;
      let n_ts = vec3f(n_tex_raw.xy * params.material_extra.x, n_tex_raw.z);
      let mapped = t_dir * n_ts.x + b_dir * n_ts.y + geom_n * n_ts.z;
      let m_len = length(mapped);
      if (m_len > 1.0e-6) {
        shading_n = mapped / m_len;
      }
    }
  }

  let orm_sample = textureSample(orm_tex, mat_sampler, uv);
  let occ_sample = textureSample(occlusion_tex, mat_sampler, uv).r;

  let base_color = clamp(params.base_color_alpha.rgb * albedo_sample.rgb, vec3f(0.0), vec3f(1.0));
  var metallic = clamp(params.metal_rough_ior_ao.x, 0.0, 1.0);
  var roughness = clamp(params.metal_rough_ior_ao.y, 0.002, 1.0);
  if (params.material_extra.w > 0.5) {
    roughness = clamp(roughness * orm_sample.g, 0.002, 1.0);
    metallic = clamp(metallic * orm_sample.b, 0.0, 1.0);
  }
  let ior = max(params.metal_rough_ior_ao.z, 1.0);
  let ao_strength = clamp(params.metal_rough_ior_ao.w, 0.0, 1.0);
  let ao = select(
    ao_strength,
    clamp(mix(1.0, occ_sample, ao_strength), 0.0, 1.0),
    (params.draw_info.w & 1u) != 0u
  );

  let diffuse_rgb = base_color * (1.0 - metallic);
  let dielec_f0 = openpbr_dielectric_f0(ior, 1.0, vec3f(1.0));
  let f0_rgb = mix(dielec_f0, base_color, metallic);

  let rt0 = vec4f(sqrt(max(diffuse_rgb, vec3f(0.0))), ao);
  let rt1 = vec4f(sqrt(max(f0_rgb, vec3f(0.0))), deferred_encode_base_roughness(roughness, 1.0));

  let motion_valid =
    params.draw_info.z != 0u &&
    input.curr_clip.w > 1.0e-6 &&
    input.prev_clip.w > 1.0e-6 &&
    input.prev_view_depth > 0.0;
  let seed_meta = select(0u, 1u, motion_valid);
  let geom_oct8 = pack_oct8_normal(geom_n);
  let flags =
    ${OPAQUE_DEFERRED_FLAG_VALID}u |
    ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u |
    (seed_meta << 3u) |
    ((geom_oct8 & 0xffffu) << 8u) |
    ((params.draw_info.y & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u);

  let rt2 = vec2u(pack2x16snorm(encode_oct16_snorm(shading_n)), flags);
  return FsMrtOut(rt0, rt1, rt2, ${NATIVE_TEMPORAL_DEFORMED_SENTINEL}u);
}
`;

/** Opaque Primary MRT WGSL: 0 Fragment storage UAVs, 0 `discard` -> 100% Hardware Early-Z preserved! */
const DEFORMED_PRIMARY_MRT_OPAQUE_WGSL = /* wgsl */ `
${DEFORMED_PRIMARY_SHARED_HEADER_WGSL}

@fragment
fn fs_mrt_opaque(input: VsOut, @builtin(front_facing) front_facing: bool) -> FsMrtOut {
  let uv = transform_deformed_uv(input.uv0);
  let albedo_sample = textureSample(albedo_tex, mat_sampler, uv);
  return evaluate_deformed_primary_mrt(input, front_facing, albedo_sample, uv);
}
`;

/** Masked Primary MRT + Velocity + Additive Emissive WGSL (0 Fragment storage UAVs). */
const DEFORMED_PRIMARY_MRT_AUX_WGSL = /* wgsl */ `
${DEFORMED_PRIMARY_SHARED_HEADER_WGSL}

@group(1) @binding(0) var<storage, read> pre_exposure_buf: array<f32>;

@fragment
fn fs_mrt_masked(input: VsOut, @builtin(front_facing) front_facing: bool) -> FsMrtOut {
  let uv = transform_deformed_uv(input.uv0);
  let albedo_sample = textureSample(albedo_tex, mat_sampler, uv);
  let alpha = albedo_sample.a * params.base_color_alpha.a;
  if (alpha < params.material_extra.y) {
    discard;
  }
  return evaluate_deformed_primary_mrt(input, front_facing, albedo_sample, uv);
}

@fragment
fn fs_velocity(input: VsOut) -> @location(0) vec2u {
  if (params.draw_info.z != 0u && input.curr_clip.w > 1.0e-6 && input.prev_clip.w > 1.0e-6 && input.prev_view_depth > 0.0) {
    let curr_uv = (input.curr_clip.xy / input.curr_clip.w) * vec2f(0.5, -0.5) + vec2f(0.5);
    let prev_uv = (input.prev_clip.xy / input.prev_clip.w) * vec2f(0.5, -0.5) + vec2f(0.5);
    let motion = curr_uv - prev_uv;
    if (all(abs(motion) < vec2f(2.0))) {
      return pack_temporal_seed(motion, input.prev_view_depth);
    }
  }
  return vec2u(0u, 0u);
}

@fragment
fn fs_emissive_additive(input: VsOut) -> @location(0) vec4f {
  let uv = transform_deformed_uv(input.uv0);
  let em_tex = textureSample(emissive_tex, mat_sampler, uv).rgb;
  let pre_exp = select(
    params.emissive_preexp.w,
    max(pre_exposure_buf[0], 1.0e-6),
    (params.draw_info.w & 2u) != 0u
  );
  let em_rgb = max(params.emissive_preexp.rgb * em_tex, vec3f(0.0)) * pre_exp;
  return vec4f(min(em_rgb, vec3f(65000.0)), 0.0);
}
`;

const DEFORMED_SHADOW_DEPTH_WGSL = /* wgsl */ `
struct DeformedShadowParams {
  view_proj: mat4x4f,
  uv_offset_scale: vec4f,
  alpha_params: vec4f, // x=alphaFactor, y=alphaCutoff
  draw_info: vec4u,    // x=vertexOffset
}

@group(0) @binding(0) var<uniform> params: DeformedShadowParams;
@group(0) @binding(1) var<storage, read> curr_vertices: array<vec4f>;
@group(0) @binding(2) var shadow_sampler: sampler;
@group(0) @binding(3) var shadow_albedo_tex: texture_2d<f32>;

struct ShadowVsOut {
  @builtin(position) clip_pos: vec4f,
  @location(0) uv0: vec2f,
}

@vertex
fn vs_shadow(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  let idx = (params.draw_info.x + vid) * 3u;
  let world_pos = curr_vertices[idx].xyz;
  return params.view_proj * vec4f(world_pos, 1.0);
}

@vertex
fn vs_shadow_masked(@builtin(vertex_index) vid: u32) -> ShadowVsOut {
  let idx = (params.draw_info.x + vid) * 3u;
  let v0 = curr_vertices[idx + 0u];
  let v1 = curr_vertices[idx + 1u];
  return ShadowVsOut(params.view_proj * vec4f(v0.xyz, 1.0), vec2f(v0.w, v1.w));
}

@fragment
fn fs_shadow_masked(input: ShadowVsOut) {
  let uv = input.uv0 * params.uv_offset_scale.zw + params.uv_offset_scale.xy;
  let alpha = textureSample(shadow_albedo_tex, shadow_sampler, uv).a * params.alpha_params.x;
  if (alpha < params.alpha_params.y) {
    discard;
  }
}
`;

function wrapModeToAddress(wrap: number | undefined): GPUAddressMode {
  if (wrap === 0 || wrap === 33071) {
    return "clamp-to-edge";
  }
  if (wrap === 2 || wrap === 33648) {
    return "mirror-repeat";
  }
  return "repeat";
}

function expandToRgba8(
  src: ArrayLike<number>,
  width: number,
  height: number,
  channels: number
): Uint8Array<ArrayBuffer> {
  const pixelCount = width * height;
  const out = new Uint8Array(pixelCount * 4);
  const isFloat = src instanceof Float32Array || src instanceof Float64Array;
  const toByte = (v: number): number => {
    const val = isFloat ? Math.round(Math.max(0, Math.min(1, v)) * 255) : Math.max(0, Math.min(255, v | 0));
    return val & 255;
  };
  for (let p = 0; p < pixelCount; p++) {
    const s = p * channels;
    const d = p * 4;
    if (channels >= 4) {
      out[d + 0] = toByte(Number(src[s + 0] ?? 255));
      out[d + 1] = toByte(Number(src[s + 1] ?? 255));
      out[d + 2] = toByte(Number(src[s + 2] ?? 255));
      out[d + 3] = toByte(Number(src[s + 3] ?? 255));
    } else if (channels === 3) {
      out[d + 0] = toByte(Number(src[s + 0] ?? 255));
      out[d + 1] = toByte(Number(src[s + 1] ?? 255));
      out[d + 2] = toByte(Number(src[s + 2] ?? 255));
      out[d + 3] = 255;
    } else if (channels === 2) {
      out[d + 0] = toByte(Number(src[s + 0] ?? 255));
      out[d + 1] = toByte(Number(src[s + 1] ?? 255));
      out[d + 2] = 0;
      out[d + 3] = 255;
    } else {
      const g = toByte(Number(src[s + 0] ?? 255));
      out[d + 0] = g;
      out[d + 1] = g;
      out[d + 2] = g;
      out[d + 3] = 255;
    }
  }
  return out;
}

function extractRawBytes(source: unknown): Uint8Array<ArrayBuffer> | null {
  if (source instanceof ArrayBuffer) {
    return new Uint8Array(source.slice(0));
  }
  if (ArrayBuffer.isView(source)) {
    const copy = new Uint8Array(source.byteLength);
    copy.set(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
    return copy;
  }
  return null;
}

export class DeformedGeometryPass {
  private readonly device: GPUDevice;
  private readonly accounting?: ResourceAccounting;

  private primaryLayout: GPUBindGroupLayout | null = null;
  private emissivePreExpLayout: GPUBindGroupLayout | null = null;
  private primaryPipelineCullBack: GPURenderPipeline | null = null;
  private primaryPipelineCullNone: GPURenderPipeline | null = null;
  private maskedPipelineCullBack: GPURenderPipeline | null = null;
  private maskedPipelineCullNone: GPURenderPipeline | null = null;
  private velocityPipelineCullBack: GPURenderPipeline | null = null;
  private velocityPipelineCullNone: GPURenderPipeline | null = null;
  private emissivePipelineCullBack: GPURenderPipeline | null = null;
  private emissivePipelineCullNone: GPURenderPipeline | null = null;

  private shadowOpaqueLayout: GPUBindGroupLayout | null = null;
  private shadowMaskedLayout: GPUBindGroupLayout | null = null;
  private shadowPipelineCullBack: GPURenderPipeline | null = null;
  private shadowPipelineCullNone: GPURenderPipeline | null = null;
  private shadowMaskedCullBack: GPURenderPipeline | null = null;
  private shadowMaskedCullNone: GPURenderPipeline | null = null;

  private primaryParamsBuffer: GPUBuffer | null = null;
  private shadowParamsBuffer: GPUBuffer | null = null;
  private dummyPreExpBuffer: GPUBuffer | null = null;
  private primarySlotCapacity = INITIAL_DRAW_UNIFORM_SLOTS;
  private shadowSlotCapacity = INITIAL_DRAW_UNIFORM_SLOTS;
  private readonly primaryStaging = new ArrayBuffer(PRIMARY_PARAMS_BYTES);
  private readonly shadowStaging = new ArrayBuffer(SHADOW_PARAMS_BYTES);
  private primarySlot = 0;
  private shadowSlot = 0;

  private fallbackWhiteTex: GPUTexture | null = null;
  private fallbackWhiteView: GPUTextureView | null = null;
  private fallbackNormalTex: GPUTexture | null = null;
  private fallbackNormalView: GPUTextureView | null = null;
  private readonly fallbackHandles: ResourceHandle[] = [];
  private readonly samplers = new Map<string, GPUSampler>();
  private readonly textureCache = new Map<string, CachedMaterialTexture>();
  private readonly pendingTextureLoads = new Map<string, Promise<void>>();
  private destroyed = false;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    this.device = device;
    this.accounting = accounting;
  }

  private createFallback1x1(
    label: string,
    rgba: readonly [number, number, number, number]
  ): { readonly tex: GPUTexture; readonly view: GPUTextureView } {
    const tex = this.device.createTexture({
      label,
      size: [1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.device.queue.writeTexture(
      { texture: tex },
      new Uint8Array(rgba),
      { bytesPerRow: 4, rowsPerImage: 1 },
      [1, 1]
    );
    if (this.accounting !== undefined) {
      this.fallbackHandles.push(
        this.accounting.created({
          kind: "texture",
          owner: "DeformedGeometryPass",
          category: "resident",
          bytes: 4,
          label
        })
      );
    }
    return { tex, view: tex.createView() };
  }

  private ensureFallbacks(): void {
    if (this.fallbackWhiteTex !== null) {
      return;
    }
    const white = this.createFallback1x1("DeformedGeometryPass/fallback-white", [255, 255, 255, 255]);
    this.fallbackWhiteTex = white.tex;
    this.fallbackWhiteView = white.view;

    const flatN = this.createFallback1x1("DeformedGeometryPass/fallback-normal", [128, 128, 255, 255]);
    this.fallbackNormalTex = flatN.tex;
    this.fallbackNormalView = flatN.view;

    this.dummyPreExpBuffer = this.device.createBuffer({
      label: "DeformedGeometryPass/dummy-preexposure",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.device.queue.writeBuffer(this.dummyPreExpBuffer, 0, new Float32Array([1, 1, 1, 1]));
    this.accounting?.trackBuffer(this.dummyPreExpBuffer, "DeformedGeometryPass", "resident");
  }

  private obtainSampler(tex: Texture | undefined): GPUSampler {
    const addressU = wrapModeToAddress(tex?.wrapS);
    const addressV = wrapModeToAddress(tex?.wrapT);
    const magNearest = tex?.magFilter === TextureFilterType.Nearest;
    const minNearest = tex?.minFilter === TextureFilterType.Nearest;
    const magFilter: GPUFilterMode = magNearest ? "nearest" : "linear";
    const minFilter: GPUFilterMode = minNearest ? "nearest" : "linear";
    const key = `${addressU}:${addressV}:${magFilter}:${minFilter}`;
    let sampler = this.samplers.get(key);
    if (sampler === undefined) {
      sampler = this.device.createSampler({
        label: `DeformedGeometryPass/sampler(${key})`,
        addressModeU: addressU,
        addressModeV: addressV,
        magFilter,
        minFilter,
        mipmapFilter: minFilter
      });
      this.samplers.set(key, sampler);
    }
    return sampler;
  }

  private textureCacheKey(tex: Texture, srgb: boolean): string {
    const imgId = tex.image?.id ?? tex.image_source?.identity ?? tex.label;
    return `${String(imgId)}:${tex.hash()}:${srgb ? "srgb" : "lin"}`;
  }

  private registerGpuTexture(
    key: string,
    label: string,
    width: number,
    height: number,
    format: "rgba8unorm" | "rgba8unorm-srgb"
  ): CachedMaterialTexture {
    const existing = this.textureCache.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const texture = this.device.createTexture({
      label,
      size: [width, height],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT
    });
    const handle =
      this.accounting !== undefined
        ? this.accounting.created({
            kind: "texture",
            owner: "DeformedGeometryPass",
            category: "resident",
            bytes: estimateTextureBytes({ format, width, height }),
            label
          })
        : undefined;
    const entry: CachedMaterialTexture = {
      texture,
      view: texture.createView(),
      handle
    };
    this.textureCache.set(key, entry);
    return entry;
  }

  private tryUploadSyncImage(tex: Texture, img: TextureImage, srgb: boolean, key: string): CachedMaterialTexture | null {
    if (img.encoded_mime_type !== undefined) {
      return null;
    }
    const format: "rgba8unorm" | "rgba8unorm-srgb" = srgb ? "rgba8unorm-srgb" : "rgba8unorm";
    const src = img.source;
    if (
      src !== null &&
      typeof src === "object" &&
      "width" in src &&
      "height" in src &&
      "data" in src &&
      "itemSize" in src
    ) {
      const s2d = src as Sampler2DLike;
      const w = Math.max(1, s2d.width | 0);
      const h = Math.max(1, s2d.height | 0);
      const rgba = expandToRgba8(s2d.data as ArrayLike<number>, w, h, Math.max(1, s2d.itemSize | 0));
      const entry = this.registerGpuTexture(key, `DeformedMaterial/${tex.label || key}`, w, h, format);
      this.device.queue.writeTexture(
        { texture: entry.texture },
        rgba,
        { bytesPerRow: w * 4, rowsPerImage: h },
        [w, h]
      );
      return entry;
    }

    if (
      src !== null &&
      typeof src === "object" &&
      "width" in src &&
      "height" in src &&
      ("close" in src || "getContext" in src)
    ) {
      const bmp = src as ImageBitmap;
      const w = Math.max(1, bmp.width | 0);
      const h = Math.max(1, bmp.height | 0);
      const entry = this.registerGpuTexture(key, `DeformedMaterial/${tex.label || key}`, w, h, format);
      this.device.queue.copyExternalImageToTexture(
        { source: bmp },
        { texture: entry.texture },
        [w, h]
      );
      return entry;
    }

    const rawBytes = extractRawBytes(src);
    if (rawBytes !== null && img.width > 0 && img.height > 0) {
      const w = img.width;
      const h = img.height;
      const ch = Math.max(1, img.channel_count | 0);
      const rgba = ch === 4 && rawBytes.byteLength >= w * h * 4 ? rawBytes : expandToRgba8(rawBytes, w, h, ch);
      const entry = this.registerGpuTexture(key, `DeformedMaterial/${tex.label || key}`, w, h, format);
      this.device.queue.writeTexture(
        { texture: entry.texture },
        rgba,
        { bytesPerRow: w * 4, rowsPerImage: h },
        [w, h]
      );
      return entry;
    }
    return null;
  }

  private scheduleAsyncTextureUpload(tex: Texture, srgb: boolean): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    const key = this.textureCacheKey(tex, srgb);
    if (this.textureCache.has(key)) {
      return Promise.resolve();
    }
    const existing = this.pendingTextureLoads.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const format: "rgba8unorm" | "rgba8unorm-srgb" = srgb ? "rgba8unorm-srgb" : "rgba8unorm";
    const task = (async () => {
      const img = tex.image;
      if (img !== undefined && img.encoded_mime_type !== undefined) {
        const bytes = extractRawBytes(img.source);
        if (bytes === null || typeof createImageBitmap !== "function") {
          return;
        }
        const bitmap = await createImageBitmap(
          new Blob([bytes], { type: img.encoded_mime_type }),
          { premultiplyAlpha: "none", colorSpaceConversion: "none" }
        );
        try {
          if (this.destroyed) {
            return;
          }
          const w = Math.max(1, bitmap.width | 0);
          const h = Math.max(1, bitmap.height | 0);
          const entry = this.registerGpuTexture(key, `DeformedMaterial/${tex.label || key}`, w, h, format);
          this.device.queue.copyExternalImageToTexture(
            { source: bitmap },
            { texture: entry.texture },
            [w, h]
          );
        } finally {
          bitmap.close();
        }
        return;
      }

      const imgSrc = tex.image_source;
      if (imgSrc !== undefined) {
        const leases = await imgSrc.read([0]);
        try {
          const lease = leases[0];
          if (!lease || this.destroyed) {
            return;
          }
          if (lease.result.representation === "exact-bytes") {
            const w = Math.max(1, imgSrc.directory.width | 0);
            const h = Math.max(1, imgSrc.directory.height | 0);
            const bytes = new Uint8Array(lease.result.bytes);
            if (bytes.byteLength >= w * h * 4) {
              const entry = this.registerGpuTexture(key, `DeformedMaterial/${tex.label || key}`, w, h, format);
              this.device.queue.writeTexture(
                { texture: entry.texture },
                bytes,
                { bytesPerRow: w * 4, rowsPerImage: h },
                [w, h]
              );
            }
          }
        } finally {
          for (const l of leases) {
            l.close();
          }
        }
      }
    })()
      .catch(() => {
        // Keep fallback 1x1 texture if an authored image fails decoding.
      })
      .finally(() => {
        this.pendingTextureLoads.delete(key);
      });

    this.pendingTextureLoads.set(key, task);
    return task;
  }

  /** Pre-decodes and uploads all `StandardMaterial` textures referenced by deformed instances. */
  async prepareMaterials(materials: Iterable<StandardMaterial | undefined>): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.ensureFallbacks();
    const tasks: Promise<void>[] = [];
    for (const mat of materials) {
      if (!mat) {
        continue;
      }
      const slots: ReadonlyArray<readonly [Texture | undefined, boolean]> = [
        [mat.texture_albedo, true],
        [mat.texture_normal, false],
        [mat.texture_orm, false],
        [mat.texture_occlusion, false],
        [mat.texture_emissive, true]
      ];
      for (const [tex, srgb] of slots) {
        if (!tex) {
          continue;
        }
        const key = this.textureCacheKey(tex, srgb);
        if (this.textureCache.has(key)) {
          continue;
        }
        if (tex.image !== undefined && this.tryUploadSyncImage(tex, tex.image, srgb, key) !== null) {
          continue;
        }
        tasks.push(this.scheduleAsyncTextureUpload(tex, srgb));
      }
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private resolveTextureView(
    tex: Texture | undefined,
    srgb: boolean,
    fallback: GPUTextureView
  ): { readonly view: GPUTextureView; readonly ready: boolean } {
    if (!tex) {
      return { view: fallback, ready: false };
    }
    const key = this.textureCacheKey(tex, srgb);
    const cached = this.textureCache.get(key);
    if (cached !== undefined) {
      return { view: cached.view, ready: true };
    }
    if (tex.image !== undefined) {
      const uploaded = this.tryUploadSyncImage(tex, tex.image, srgb, key);
      if (uploaded !== null) {
        return { view: uploaded.view, ready: true };
      }
    }
    void this.scheduleAsyncTextureUpload(tex, srgb);
    return { view: fallback, ready: false };
  }

  /** Releases cached deformed material textures when a deformed scene is unloaded. */
  releaseCachedMaterialTextures(): void {
    for (const entry of this.textureCache.values()) {
      entry.texture.destroy();
      if (entry.handle !== undefined) {
        this.accounting?.destroyed(entry.handle);
      }
    }
    this.textureCache.clear();
  }

  private ensurePrimaryUniformCapacity(neededSlots: number): void {
    if (this.primaryParamsBuffer !== null && neededSlots <= this.primarySlotCapacity) {
      return;
    }
    let nextCap = this.primarySlotCapacity;
    while (nextCap < neededSlots) {
      nextCap *= 2;
    }
    if (this.primaryParamsBuffer !== null) {
      this.accounting?.destroyedPhysical(this.primaryParamsBuffer);
      this.primaryParamsBuffer.destroy();
    }
    this.primarySlotCapacity = nextCap;
    this.primarySlot = 0;
    this.primaryParamsBuffer = this.device.createBuffer({
      label: "DeformedGeometryPass/primary-params-ring",
      size: this.primarySlotCapacity * PRIMARY_UNIFORM_SLOT_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.primaryParamsBuffer, "DeformedGeometryPass", "resident");
  }

  private ensureShadowUniformCapacity(neededSlots: number): void {
    if (this.shadowParamsBuffer !== null && neededSlots <= this.shadowSlotCapacity) {
      return;
    }
    let nextCap = this.shadowSlotCapacity;
    while (nextCap < neededSlots) {
      nextCap *= 2;
    }
    if (this.shadowParamsBuffer !== null) {
      this.accounting?.destroyedPhysical(this.shadowParamsBuffer);
      this.shadowParamsBuffer.destroy();
    }
    this.shadowSlotCapacity = nextCap;
    this.shadowSlot = 0;
    this.shadowParamsBuffer = this.device.createBuffer({
      label: "DeformedGeometryPass/shadow-params-ring",
      size: this.shadowSlotCapacity * SHADOW_UNIFORM_SLOT_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.shadowParamsBuffer, "DeformedGeometryPass", "resident");
  }

  private ensurePipelines(): void {
    if (this.primaryPipelineCullBack !== null) {
      return;
    }
    this.ensureFallbacks();
    assertCore8StorageBudget("DeformedGeometryPass/PrimaryMRT", 2);
    assertCore8StorageBudget("DeformedGeometryPass/EmissiveAdditive", 2);
    assertCore8StorageBudget("DeformedGeometryPass/ShadowDepth", 1);
    assertFragmentShaderEarlyZCompliant(
      "DeformedGeometryPass/PrimaryMRT",
      DEFORMED_PRIMARY_MRT_OPAQUE_WGSL
    );

    const primaryEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: PRIMARY_PARAMS_BYTES }
      },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } }
    ];
    this.primaryLayout = this.device.createBindGroupLayout({
      label: "DeformedGeometryPass/PrimaryMRT bgl",
      entries: primaryEntries
    });

    const preExpEntries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } }
    ];
    this.emissivePreExpLayout = this.device.createBindGroupLayout({
      label: "DeformedGeometryPass/EmissivePreExp bgl",
      entries: preExpEntries
    });

    const opaqueModule = this.device.createShaderModule({
      label: "DeformedGeometryPass/PrimaryMRT opaque wgsl",
      code: DEFORMED_PRIMARY_MRT_OPAQUE_WGSL
    });
    const auxModule = this.device.createShaderModule({
      label: "DeformedGeometryPass/PrimaryMRT aux wgsl",
      code: DEFORMED_PRIMARY_MRT_AUX_WGSL
    });
    const primaryPipelineLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [this.primaryLayout]
    });
    const emissivePipelineLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [this.primaryLayout, this.emissivePreExpLayout]
    });

    const mrtTargets: GPUColorTargetState[] = [
      { format: OPAQUE_DEFERRED_RT0_FORMAT },
      { format: OPAQUE_DEFERRED_RT1_FORMAT },
      { format: OPAQUE_DEFERRED_RT2_FORMAT },
      { format: NATIVE_TEMPORAL_IDENTITY_FORMAT }
    ];

    const makeOpaquePrimary = (cullMode: GPUCullMode): GPURenderPipeline => {
      const label = `DeformedGeometryPass/PrimaryMRT (${cullMode})`;
      const audit = recordProductionPipelineAudit(this.device, {
        label,
        kind: "render",
        layoutDescriptors: [{ entries: primaryEntries }],
        fragmentWgsl: DEFORMED_PRIMARY_MRT_OPAQUE_WGSL,
        isPrimaryVisibility: true
      });
      const pipeline = this.device.createRenderPipeline({
        label,
        layout: primaryPipelineLayout,
        vertex: { module: opaqueModule, entryPoint: "vs_main" },
        fragment: {
          module: opaqueModule,
          entryPoint: "fs_mrt_opaque",
          targets: mrtTargets
        },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater-equal"
        }
      });
      bindProductionPipelineObject(this.device, audit, pipeline);
      return pipeline;
    };

    const makeMaskedPrimary = (cullMode: GPUCullMode): GPURenderPipeline => {
      const label = `DeformedGeometryPass/PrimaryMRTMasked (${cullMode})`;
      const audit = recordProductionPipelineAudit(this.device, {
        label,
        kind: "render",
        layoutDescriptors: [{ entries: primaryEntries }],
        fragmentWgsl: DEFORMED_PRIMARY_MRT_AUX_WGSL,
        isPrimaryVisibility: false
      });
      const pipeline = this.device.createRenderPipeline({
        label,
        layout: primaryPipelineLayout,
        vertex: { module: auxModule, entryPoint: "vs_main" },
        fragment: {
          module: auxModule,
          entryPoint: "fs_mrt_masked",
          targets: mrtTargets
        },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater-equal"
        }
      });
      bindProductionPipelineObject(this.device, audit, pipeline);
      return pipeline;
    };

    const makeVelocity = (cullMode: GPUCullMode): GPURenderPipeline => {
      const label = `DeformedGeometryPass/MotionVectors (${cullMode})`;
      const audit = recordProductionPipelineAudit(this.device, {
        label,
        kind: "render",
        layoutDescriptors: [{ entries: primaryEntries }],
        fragmentWgsl: DEFORMED_PRIMARY_MRT_AUX_WGSL,
        isPrimaryVisibility: false
      });
      const pipeline = this.device.createRenderPipeline({
        label,
        layout: primaryPipelineLayout,
        vertex: { module: auxModule, entryPoint: "vs_main" },
        fragment: {
          module: auxModule,
          entryPoint: "fs_velocity",
          targets: [{ format: NATIVE_TEMPORAL_SEED_FORMAT }]
        },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: false,
          depthCompare: "equal"
        }
      });
      bindProductionPipelineObject(this.device, audit, pipeline);
      return pipeline;
    };

    const makeEmissive = (cullMode: GPUCullMode): GPURenderPipeline => {
      const label = `DeformedGeometryPass/EmissiveAdditive (${cullMode})`;
      const audit = recordProductionPipelineAudit(this.device, {
        label,
        kind: "render",
        layoutDescriptors: [{ entries: primaryEntries }, { entries: preExpEntries }],
        fragmentWgsl: DEFORMED_PRIMARY_MRT_AUX_WGSL,
        isPrimaryVisibility: false
      });
      const pipeline = this.device.createRenderPipeline({
        label,
        layout: emissivePipelineLayout,
        vertex: { module: auxModule, entryPoint: "vs_main" },
        fragment: {
          module: auxModule,
          entryPoint: "fs_emissive_additive",
          targets: [
            {
              format: "rgba16float",
              blend: {
                color: { srcFactor: "one", dstFactor: "one", operation: "add" },
                alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" }
              },
              writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE
            }
          ]
        },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: false,
          depthCompare: "equal"
        }
      });
      bindProductionPipelineObject(this.device, audit, pipeline);
      return pipeline;
    };

    this.primaryPipelineCullBack = makeOpaquePrimary("back");
    this.primaryPipelineCullNone = makeOpaquePrimary("none");
    this.maskedPipelineCullBack = makeMaskedPrimary("back");
    this.maskedPipelineCullNone = makeMaskedPrimary("none");
    this.velocityPipelineCullBack = makeVelocity("back");
    this.velocityPipelineCullNone = makeVelocity("none");
    this.emissivePipelineCullBack = makeEmissive("back");
    this.emissivePipelineCullNone = makeEmissive("none");

    const shadowOpaqueEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: SHADOW_PARAMS_BYTES }
      },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }
    ];
    const shadowMaskedEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: SHADOW_PARAMS_BYTES }
      },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } }
    ];
    this.shadowOpaqueLayout = this.device.createBindGroupLayout({
      label: "DeformedGeometryPass/ShadowDepth opaque bgl",
      entries: shadowOpaqueEntries
    });
    this.shadowMaskedLayout = this.device.createBindGroupLayout({
      label: "DeformedGeometryPass/ShadowDepth masked bgl",
      entries: shadowMaskedEntries
    });
    const shadowModule = this.device.createShaderModule({
      label: "DeformedGeometryPass/ShadowDepth wgsl",
      code: DEFORMED_SHADOW_DEPTH_WGSL
    });
    const shadowOpaqueLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [this.shadowOpaqueLayout]
    });
    const shadowMaskedLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [this.shadowMaskedLayout]
    });
    const makeOpaqueShadow = (cullMode: GPUCullMode): GPURenderPipeline => {
      const label = `DeformedGeometryPass/ShadowDepth (${cullMode})`;
      const audit = recordProductionPipelineAudit(this.device, {
        label,
        kind: "render",
        layoutDescriptors: [{ entries: shadowOpaqueEntries }],
        isPrimaryVisibility: false
      });
      const pipeline = this.device.createRenderPipeline({
        label,
        layout: shadowOpaqueLayout,
        vertex: { module: shadowModule, entryPoint: "vs_shadow" },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater-equal"
        }
      });
      bindProductionPipelineObject(this.device, audit, pipeline);
      return pipeline;
    };
    const makeMaskedShadow = (cullMode: GPUCullMode): GPURenderPipeline => {
      const label = `DeformedGeometryPass/ShadowDepthMasked (${cullMode})`;
      const audit = recordProductionPipelineAudit(this.device, {
        label,
        kind: "render",
        layoutDescriptors: [{ entries: shadowMaskedEntries }],
        fragmentWgsl: DEFORMED_SHADOW_DEPTH_WGSL,
        isPrimaryVisibility: false
      });
      const pipeline = this.device.createRenderPipeline({
        label,
        layout: shadowMaskedLayout,
        vertex: { module: shadowModule, entryPoint: "vs_shadow_masked" },
        fragment: { module: shadowModule, entryPoint: "fs_shadow_masked", targets: [] },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater-equal"
        }
      });
      bindProductionPipelineObject(this.device, audit, pipeline);
      return pipeline;
    };

    this.shadowPipelineCullBack = makeOpaqueShadow("back");
    this.shadowPipelineCullNone = makeOpaqueShadow("none");
    this.shadowMaskedCullBack = makeMaskedShadow("back");
    this.shadowMaskedCullNone = makeMaskedShadow("none");

    this.ensurePrimaryUniformCapacity(INITIAL_DRAW_UNIFORM_SLOTS);
    this.ensureShadowUniformCapacity(INITIAL_DRAW_UNIFORM_SLOTS);
  }

  private buildDrawBindGroup(
    deformed: DeformedFrameProduct,
    draw: DeformedInstanceDraw
  ): {
    readonly group: GPUBindGroup;
    readonly hasNormalTex: boolean;
    readonly hasOrmTex: boolean;
    readonly hasOccTex: boolean;
  } {
    const mat = draw.material;
    const sampler = this.obtainSampler(mat?.texture_albedo ?? mat?.texture_normal ?? mat?.texture_orm);
    const albedo = this.resolveTextureView(mat?.texture_albedo, true, this.fallbackWhiteView!);
    const normal = this.resolveTextureView(mat?.texture_normal, false, this.fallbackNormalView!);
    const orm = this.resolveTextureView(mat?.texture_orm, false, this.fallbackWhiteView!);
    const occ = this.resolveTextureView(mat?.texture_occlusion, false, this.fallbackWhiteView!);
    const emissive = this.resolveTextureView(mat?.texture_emissive, true, this.fallbackWhiteView!);

    const group = this.device.createBindGroup({
      label: `DeformedGeometryPass/PrimaryMRT bg-${draw.id}`,
      layout: this.primaryLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.primaryParamsBuffer!, offset: 0, size: PRIMARY_PARAMS_BYTES } },
        { binding: 1, resource: { buffer: deformed.currentVerticesBuffer } },
        { binding: 2, resource: { buffer: deformed.previousVerticesBuffer } },
        { binding: 3, resource: sampler },
        { binding: 4, resource: albedo.view },
        { binding: 5, resource: normal.view },
        { binding: 6, resource: orm.view },
        { binding: 7, resource: occ.view },
        { binding: 8, resource: emissive.view }
      ]
    });
    return {
      group,
      hasNormalTex: normal.ready,
      hasOrmTex: orm.ready,
      hasOccTex: occ.ready
    };
  }

  encodePrimaryMrt(encoder: GPUCommandEncoder, input: DeformedPrimaryMrtInput): void {
    if (this.destroyed || input.deformed.count === 0) {
      return;
    }
    this.ensurePipelines();
    this.ensurePrimaryUniformCapacity(Math.max(INITIAL_DRAW_UNIFORM_SLOTS, input.deformed.draws.length * 4));

    const prevValid = input.deformed.previousValid && input.hasPreviousCamera ? 1 : 0;
    const view = new DataView(this.primaryStaging);
    for (let i = 0; i < 16; i++) {
      view.setFloat32(i * 4, Number(input.viewProjection[i] ?? 0), true);
      view.setFloat32(64 + i * 4, Number(input.previousViewProjection[i] ?? 0), true);
      view.setFloat32(128 + i * 4, Number(input.previousView[i] ?? 0), true);
    }

    const drawCommands: Array<{
      readonly group: GPUBindGroup;
      readonly dynamicOffset: number;
      readonly indexCount: number;
      readonly indexOffset: number;
      readonly doubleSided: boolean;
      readonly alphaTested: boolean;
    }> = [];

    for (const draw of input.deformed.draws) {
      if (draw.indexCount === 0) {
        continue;
      }
      const bound = this.buildDrawBindGroup(input.deformed, draw);
      const mat = draw.material;
      const uvOffset = mat?.base_color_uv_offset ?? [0, 0];
      const uvScale = mat?.base_color_uv_scale ?? [1, 1];
      const normalScale = mat?.normal_scale ?? 1.0;

      view.setFloat32(192, draw.baseColor[0], true);
      view.setFloat32(196, draw.baseColor[1], true);
      view.setFloat32(200, draw.baseColor[2], true);
      view.setFloat32(204, draw.alpha, true);

      view.setFloat32(208, draw.metallic, true);
      view.setFloat32(212, draw.roughness, true);
      view.setFloat32(216, draw.ior, true);
      view.setFloat32(220, draw.ao, true);

      view.setFloat32(224, normalScale, true);
      view.setFloat32(228, draw.alphaCutoff, true);
      view.setFloat32(232, bound.hasNormalTex ? 1 : 0, true);
      view.setFloat32(236, bound.hasOrmTex ? 1 : 0, true);

      view.setFloat32(240, draw.emissive[0], true);
      view.setFloat32(244, draw.emissive[1], true);
      view.setFloat32(248, draw.emissive[2], true);
      view.setFloat32(252, 1.0, true);

      view.setFloat32(256, uvOffset[0], true);
      view.setFloat32(260, uvOffset[1], true);
      view.setFloat32(264, uvScale[0], true);
      view.setFloat32(268, uvScale[1], true);

      view.setUint32(272, draw.vertexOffset >>> 0, true);
      view.setUint32(276, input.frameIndex >>> 0, true);
      view.setUint32(280, prevValid >>> 0, true);
      view.setUint32(284, bound.hasOccTex ? 1 : 0, true);

      const slot = this.primarySlot % this.primarySlotCapacity;
      this.primarySlot = (this.primarySlot + 1) % this.primarySlotCapacity;
      const dynamicOffset = slot * PRIMARY_UNIFORM_SLOT_STRIDE;
      this.device.queue.writeBuffer(this.primaryParamsBuffer!, dynamicOffset, this.primaryStaging);

      drawCommands.push({
        group: bound.group,
        dynamicOffset,
        indexCount: draw.indexCount,
        indexOffset: draw.indexOffset,
        doubleSided: draw.doubleSided,
        alphaTested: draw.alphaTested
      });
    }
    if (drawCommands.length === 0) {
      return;
    }

    // Pass 1A: Core-compliant 28 B/px MRT (RT0 + RT1 + RT2 + identity) + Reverse-Z depth write (0 UAVs).
    const mrtPass = encoder.beginRenderPass({
      label: "DeformedGeometry/PrimaryMRT",
      colorAttachments: [
        { view: input.rt0View, loadOp: "load", storeOp: "store" },
        { view: input.rt1View, loadOp: "load", storeOp: "store" },
        { view: input.rt2View, loadOp: "load", storeOp: "store" },
        { view: input.identityView, loadOp: "load", storeOp: "store" }
      ],
      depthStencilAttachment: {
        view: input.depthView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    mrtPass.setViewport(0, 0, input.width, input.height, 0, 1);
    mrtPass.setScissorRect(0, 0, input.width, input.height);
    mrtPass.setIndexBuffer(input.deformed.indicesBuffer, "uint32");
    for (const cmd of drawCommands) {
      const pipeline = cmd.alphaTested
        ? (cmd.doubleSided ? this.maskedPipelineCullNone! : this.maskedPipelineCullBack!)
        : (cmd.doubleSided ? this.primaryPipelineCullNone! : this.primaryPipelineCullBack!);
      noteProductionPipelineExecuted(this.device, pipeline);
      mrtPass.setPipeline(pipeline);
      mrtPass.setBindGroup(0, cmd.group, [cmd.dynamicOffset]);
      mrtPass.drawIndexed(cmd.indexCount, 1, cmd.indexOffset, 0, 0);
    }
    mrtPass.end();

    // Pass 1B: Depth-equal per-vertex motion vectors (8 B/px <= 32 B, 0 UAVs).
    const velPass = encoder.beginRenderPass({
      label: "DeformedGeometry/MotionVectors",
      colorAttachments: [{ view: input.dynamicVelocityView, loadOp: "load", storeOp: "store" }],
      depthStencilAttachment: {
        view: input.depthView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    velPass.setViewport(0, 0, input.width, input.height, 0, 1);
    velPass.setScissorRect(0, 0, input.width, input.height);
    velPass.setIndexBuffer(input.deformed.indicesBuffer, "uint32");
    for (const cmd of drawCommands) {
      const pipeline = cmd.doubleSided ? this.velocityPipelineCullNone! : this.velocityPipelineCullBack!;
      noteProductionPipelineExecuted(this.device, pipeline);
      velPass.setPipeline(pipeline);
      velPass.setBindGroup(0, cmd.group, [cmd.dynamicOffset]);
      velPass.drawIndexed(cmd.indexCount, 1, cmd.indexOffset, 0, 0);
    }
    velPass.end();
  }

  /** Optional depth-equal additive emissive pass onto `nativeHdr` (0 passes when no draw has emissive). */
  encodeEmissiveAdditive(encoder: GPUCommandEncoder, input: DeformedEmissiveInput): void {
    if (this.destroyed || input.deformed.count === 0 || !input.deformed.hasEmissiveDraws) {
      return;
    }
    this.ensurePipelines();
    this.ensurePrimaryUniformCapacity(Math.max(INITIAL_DRAW_UNIFORM_SLOTS, input.deformed.draws.length * 4));

    const view = new DataView(this.primaryStaging);
    for (let i = 0; i < 16; i++) {
      const vp = Number(input.viewProjection[i] ?? 0);
      view.setFloat32(i * 4, vp, true);
      view.setFloat32(64 + i * 4, vp, true);
      view.setFloat32(128 + i * 4, i % 5 === 0 ? 1 : 0, true);
    }

    const usePreExpBuf = input.preExposureBuffer !== undefined;
    const preExpScale = Number.isFinite(input.preExposureMultiplier) ? input.preExposureMultiplier! : 1.0;
    const preExpGroup = this.device.createBindGroup({
      label: "DeformedGeometryPass/EmissivePreExp bg",
      layout: this.emissivePreExpLayout!,
      entries: [
        {
          binding: 0,
          resource: { buffer: input.preExposureBuffer ?? this.dummyPreExpBuffer! }
        }
      ]
    });

    const drawCommands: Array<{
      readonly group: GPUBindGroup;
      readonly dynamicOffset: number;
      readonly indexCount: number;
      readonly indexOffset: number;
      readonly doubleSided: boolean;
    }> = [];

    for (const draw of input.deformed.draws) {
      if (draw.indexCount === 0) {
        continue;
      }
      const mat = draw.material;
      const hasEmissive =
        draw.emissive[0] > 1e-6 ||
        draw.emissive[1] > 1e-6 ||
        draw.emissive[2] > 1e-6 ||
        mat?.texture_emissive !== undefined;
      if (!hasEmissive) {
        continue;
      }

      const bound = this.buildDrawBindGroup(input.deformed, draw);
      const uvOffset = mat?.emissive_uv_offset ?? mat?.base_color_uv_offset ?? [0, 0];
      const uvScale = mat?.emissive_uv_scale ?? mat?.base_color_uv_scale ?? [1, 1];

      view.setFloat32(240, draw.emissive[0], true);
      view.setFloat32(244, draw.emissive[1], true);
      view.setFloat32(248, draw.emissive[2], true);
      view.setFloat32(252, preExpScale, true);

      view.setFloat32(256, uvOffset[0], true);
      view.setFloat32(260, uvOffset[1], true);
      view.setFloat32(264, uvScale[0], true);
      view.setFloat32(268, uvScale[1], true);

      view.setUint32(272, draw.vertexOffset >>> 0, true);
      view.setUint32(276, 0, true);
      view.setUint32(280, 0, true);
      view.setUint32(284, usePreExpBuf ? 2 : 0, true);

      const slot = this.primarySlot % this.primarySlotCapacity;
      this.primarySlot = (this.primarySlot + 1) % this.primarySlotCapacity;
      const dynamicOffset = slot * PRIMARY_UNIFORM_SLOT_STRIDE;
      this.device.queue.writeBuffer(this.primaryParamsBuffer!, dynamicOffset, this.primaryStaging);

      drawCommands.push({
        group: bound.group,
        dynamicOffset,
        indexCount: draw.indexCount,
        indexOffset: draw.indexOffset,
        doubleSided: draw.doubleSided
      });
    }
    if (drawCommands.length === 0) {
      return;
    }

    const pass = encoder.beginRenderPass({
      label: "DeformedGeometry/EmissiveAdditive",
      colorAttachments: [{ view: input.hdrTargetView, loadOp: "load", storeOp: "store" }],
      depthStencilAttachment: {
        view: input.depthView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    pass.setViewport(0, 0, input.width, input.height, 0, 1);
    pass.setScissorRect(0, 0, input.width, input.height);
    pass.setIndexBuffer(input.deformed.indicesBuffer, "uint32");
    pass.setBindGroup(1, preExpGroup);
    for (const cmd of drawCommands) {
      const pipeline = cmd.doubleSided ? this.emissivePipelineCullNone! : this.emissivePipelineCullBack!;
      noteProductionPipelineExecuted(this.device, pipeline);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, cmd.group, [cmd.dynamicOffset]);
      pass.drawIndexed(cmd.indexCount, 1, cmd.indexOffset, 0, 0);
    }
    pass.end();
  }

  encodeShadowDepth(
    encoder: GPUCommandEncoder,
    deformed: DeformedFrameProduct,
    atlasDepthView: GPUTextureView,
    views: readonly DeformedShadowViewSpec[]
  ): void {
    if (this.destroyed || deformed.count === 0 || views.length === 0) {
      return;
    }
    const casters = deformed.draws.filter((d) => d.castsShadow && d.indexCount > 0);
    if (casters.length === 0) {
      return;
    }
    this.ensurePipelines();
    this.ensureShadowUniformCapacity(
      Math.max(INITIAL_DRAW_UNIFORM_SLOTS, casters.length * views.length * 2)
    );

    const opaqueGroup = this.device.createBindGroup({
      label: "DeformedGeometryPass/ShadowDepth opaque bg",
      layout: this.shadowOpaqueLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.shadowParamsBuffer!, offset: 0, size: SHADOW_PARAMS_BYTES } },
        { binding: 1, resource: { buffer: deformed.currentVerticesBuffer } }
      ]
    });

    const pass = encoder.beginRenderPass({
      label: "DeformedGeometry/ShadowAtlasDepth",
      colorAttachments: [],
      depthStencilAttachment: {
        view: atlasDepthView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    pass.setIndexBuffer(deformed.indicesBuffer, "uint32");

    const view = new DataView(this.shadowStaging);
    for (const sv of views) {
      pass.setViewport(sv.rect.ox, sv.rect.oy, sv.rect.size, sv.rect.size, 0, 1);
      const sc = sv.scissor ?? { x: sv.rect.ox, y: sv.rect.oy, w: sv.rect.size, h: sv.rect.size };
      pass.setScissorRect(sc.x, sc.y, sc.w, sc.h);
      for (let i = 0; i < 16; i++) {
        view.setFloat32(i * 4, Number(sv.viewProj[sv.viewProjOffset + i] ?? 0), true);
      }
      for (const draw of casters) {
        const mat = draw.material;
        const uvOffset = mat?.base_color_uv_offset ?? [0, 0];
        const uvScale = mat?.base_color_uv_scale ?? [1, 1];
        view.setFloat32(64, uvOffset[0], true);
        view.setFloat32(68, uvOffset[1], true);
        view.setFloat32(72, uvScale[0], true);
        view.setFloat32(76, uvScale[1], true);
        view.setFloat32(80, draw.alpha, true);
        view.setFloat32(84, draw.alphaCutoff, true);
        view.setFloat32(88, 0, true);
        view.setFloat32(92, 0, true);
        view.setUint32(96, draw.vertexOffset >>> 0, true);
        view.setUint32(100, 0, true);
        view.setUint32(104, 0, true);
        view.setUint32(108, 0, true);

        const slot = this.shadowSlot % this.shadowSlotCapacity;
        this.shadowSlot = (this.shadowSlot + 1) % this.shadowSlotCapacity;
        const dynamicOffset = slot * SHADOW_UNIFORM_SLOT_STRIDE;
        this.device.queue.writeBuffer(this.shadowParamsBuffer!, dynamicOffset, this.shadowStaging);

        if (draw.alphaTested) {
          const sampler = this.obtainSampler(mat?.texture_albedo);
          const albedo = this.resolveTextureView(mat?.texture_albedo, true, this.fallbackWhiteView!);
          const maskedGroup = this.device.createBindGroup({
            label: `DeformedGeometryPass/ShadowDepth masked bg-${draw.id}`,
            layout: this.shadowMaskedLayout!,
            entries: [
              { binding: 0, resource: { buffer: this.shadowParamsBuffer!, offset: 0, size: SHADOW_PARAMS_BYTES } },
              { binding: 1, resource: { buffer: deformed.currentVerticesBuffer } },
              { binding: 2, resource: sampler },
              { binding: 3, resource: albedo.view }
            ]
          });
          const pipeline = draw.doubleSided ? this.shadowMaskedCullNone! : this.shadowMaskedCullBack!;
          noteProductionPipelineExecuted(this.device, pipeline);
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, maskedGroup, [dynamicOffset]);
        } else {
          const pipeline = draw.doubleSided ? this.shadowPipelineCullNone! : this.shadowPipelineCullBack!;
          noteProductionPipelineExecuted(this.device, pipeline);
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, opaqueGroup, [dynamicOffset]);
        }
        pass.drawIndexed(draw.indexCount, 1, draw.indexOffset, 0, 0);
      }
    }
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.releaseCachedMaterialTextures();
    for (const tex of [this.fallbackWhiteTex, this.fallbackNormalTex]) {
      tex?.destroy();
    }
    for (const handle of this.fallbackHandles.splice(0)) {
      this.accounting?.destroyed(handle);
    }
    this.fallbackWhiteTex = null;
    this.fallbackWhiteView = null;
    this.fallbackNormalTex = null;
    this.fallbackNormalView = null;
    this.samplers.clear();
    if (this.dummyPreExpBuffer !== null) {
      this.accounting?.destroyedPhysical(this.dummyPreExpBuffer);
      this.dummyPreExpBuffer.destroy();
      this.dummyPreExpBuffer = null;
    }
    if (this.primaryParamsBuffer !== null) {
      this.accounting?.destroyedPhysical(this.primaryParamsBuffer);
      this.primaryParamsBuffer.destroy();
      this.primaryParamsBuffer = null;
    }
    if (this.shadowParamsBuffer !== null) {
      this.accounting?.destroyedPhysical(this.shadowParamsBuffer);
      this.shadowParamsBuffer.destroy();
      this.shadowParamsBuffer = null;
    }
    this.primaryPipelineCullBack = null;
    this.primaryPipelineCullNone = null;
    this.maskedPipelineCullBack = null;
    this.maskedPipelineCullNone = null;
    this.velocityPipelineCullBack = null;
    this.velocityPipelineCullNone = null;
    this.emissivePipelineCullBack = null;
    this.emissivePipelineCullNone = null;
    this.shadowPipelineCullBack = null;
    this.shadowPipelineCullNone = null;
    this.shadowMaskedCullBack = null;
    this.shadowMaskedCullNone = null;
    this.primaryLayout = null;
    this.emissivePreExpLayout = null;
    this.shadowOpaqueLayout = null;
    this.shadowMaskedLayout = null;
  }
}
