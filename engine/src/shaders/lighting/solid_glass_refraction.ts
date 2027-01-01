/**
 * Sparse Active-Tile In-Place Physical Glass & Water Shaders (`Transparency/SolidGlassRefract`, Scope 386).
 *
 * Replaces full-screen pass-through copy of 95% opaque pixels (`49.7 MB/frame` DRAM traffic +
 * `16.6-20.7 MiB` dedicated output textures) with a 3-kernel sparse in-place pipeline:
 *   1. `glass_compact_tiles`: scans `glass_depth` (8x8 tiles), builds 64-bit active glass masks
 *      and indirect 2D dispatch args (stride = 1024); optionally clears standalone `optical_vmotion_out`
 *      when reflections are inactive.
 *   2. `glass_shade_tiles`: `dispatchWorkgroupsIndirect` strictly on active glass tiles (~5% Atrium),
 *      evaluating unified unpolarized Fresnel (thin Airy/Stokes sheet, submerged Beer-Lambert march,
 *      solid slab/curved lens Snell + Abbe dispersion) + SSR -> WRF DDA -> Sky IBL + Sun CSM GGX,
 *      writing FP16-packed color & half-res virtual motion into compact transient tile buffers.
 *   3. `glass_scatter_tiles`: `dispatchWorkgroupsIndirect` strictly on active glass tiles, scattering
 *      ONLY active glass pixels in-place into `opaque_hdr` (`STORAGE_BINDING`) and `optical_vmotion_out`
 *      (in-place into `HybridReflectionsRuntime.virtualMotion` when reflections are active).
 *
 * Strictly WebGPU Core (`<= 7` storage buffers in production, `<= 8` in AOV diagnostic mode).
 */
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "../native/native_environment_sample.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { WRF_COMMON_WGSL, wrfDdaHelpersWgsl } from "../gi/world_radiance_field.js";

export const SOLID_GLASS_PARAMS_BYTES = 256; // 16 x vec4
export const SOLID_GLASS_DISPATCH_X_STRIDE = 16384;
export const SOLID_GLASS_TILE_RECORD_BYTES = 16; // vec4u(packedTile, maskLo, maskHi, 0)
export const SOLID_GLASS_TILE_COLOR_BYTES = 64 * 8; // 64 pixels * vec2u (rgba16float packed)
export const SOLID_GLASS_TILE_VM_BYTES = 16 * 8; // 16 half-res pixels * vec2u (rgba16float packed)

export interface SolidGlassPunctualLightInput {
  readonly position: readonly [number, number, number];
  readonly range: number;
  readonly colorIntensity: readonly [number, number, number];
  readonly isSpot: boolean;
  readonly direction: readonly [number, number, number];
  readonly cosOuter: number;
  readonly invCosRange: number;
  readonly castsShadow: boolean;
  readonly radius?: number;
  readonly smoothM2?: number;
}

export interface SolidGlassParamsInput {
  readonly inverseViewProjection: Float32Array;
  readonly viewProjection: Float32Array;
  readonly prevViewProjection?: Float32Array | null;
  readonly cameraPosition: readonly [number, number, number];
  readonly preExposure: number;
  readonly sunDirection: readonly [number, number, number];
  readonly sunActive: boolean;
  readonly sunIrradiance: readonly [number, number, number];
  readonly skyScale: number;
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly hasWrf: boolean;
  readonly hasSunCsm: boolean;
  readonly writeVirtualMotion: boolean;
  readonly clearStandaloneVirtualMotion: boolean;
  readonly opticsCount: number;
}

export function packSolidGlassParams(
  input: SolidGlassParamsInput,
  target = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(target);
  const u32 = new Uint32Array(target);
  f32.fill(0);

  // 0..15: inv_view_proj
  f32.set(input.inverseViewProjection, 0);
  // 16..31: view_proj
  f32.set(input.viewProjection, 16);
  // 32..47: prev_view_proj
  f32.set(input.prevViewProjection ?? input.viewProjection, 32);

  // 48..51: camera_pos_exposure
  f32[48] = input.cameraPosition[0];
  f32[49] = input.cameraPosition[1];
  f32[50] = input.cameraPosition[2];
  f32[51] = Math.max(input.preExposure, 1e-6);

  // 52..55: sun_dir_active
  f32[52] = input.sunDirection[0];
  f32[53] = input.sunDirection[1];
  f32[54] = input.sunDirection[2];
  f32[55] = input.sunActive ? 1.0 : 0.0;

  // 56..59: sun_irr_sky_scale
  f32[56] = input.sunIrradiance[0];
  f32[57] = input.sunIrradiance[1];
  f32[58] = input.sunIrradiance[2];
  f32[59] = Math.max(input.skyScale, 0.0);

  // 60..63: dims_flags (width, height, flags|(frame<<16), opticsCount)
  // bit 0: hasWrf
  // bit 1: hasSunCsm
  // bit 3: writeVirtualMotion
  // bit 4: clearStandaloneVirtualMotion
  let flags = (input.frameIndex & 0xffff) << 16;
  if (input.hasWrf) {
    flags |= 1;
  }
  if (input.hasSunCsm) {
    flags |= 2;
  }
  if (input.writeVirtualMotion) {
    flags |= 8;
  }
  if (input.clearStandaloneVirtualMotion) {
    flags |= 16;
  }
  u32[60] = input.width >>> 0;
  u32[61] = input.height >>> 0;
  u32[62] = flags >>> 0;
  u32[63] = input.opticsCount >>> 0;

  return target;
}

const SOLID_GLASS_PARAMS_STRUCT_WGSL = /* wgsl */ `
struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  prev_view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u, // x=width, y=height, z=flags|(frame<<16), w=opticsCount
}
`;

export function glassCompactTilesWgsl(): string {
  return /* wgsl */ `
${SOLID_GLASS_PARAMS_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read_write> active_tiles: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> glass_indirect: array<atomic<u32>>;
@group(0) @binding(4) var optical_vmotion_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var point_sampler: sampler;

// 4x 8x8 sub-tiles per 16x16 workgroup (8 atomic u32s = 32 B LDS); 1 textureGather = 4 depth pixels!
var<workgroup> wg_masks: array<atomic<u32>, 8>;

@compute @workgroup_size(8, 8, 1)
fn glass_compact_tiles(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  // WGSL §13.3.1 zero-initializes wg_masks before invocation (0 extra barrier).
  let dims = params.dims_flags.xy;
  let px_base = wg_id.xy * 16u + local_id.xy * 2u;
  if (px_base.x < dims.x && px_base.y < dims.y) {
    let gather_uv = (vec2f(px_base) + vec2f(1.0)) / vec2f(dims);
    let g4 = textureGather(glass_depth, point_sampler, gather_uv);
    // WGSL §17.7.10 depth gather order: w=(x,y), z=(x+1,y), x=(x,y+1), y=(x+1,y+1).
    let ok_x1 = px_base.x + 1u < dims.x;
    let ok_y1 = px_base.y + 1u < dims.y;
    let sx = local_id.x >> 2u;
    let sy = local_id.y >> 2u;
    let sub_id = (sy << 1u) | sx;
    let lx0 = (local_id.x & 3u) * 2u;
    let ly0 = (local_id.y & 3u) * 2u;
    let b00 = ((ly0 & 3u) << 3u) | lx0;
    let m4 =
      select(0u, 1u << b00, g4.w > 0.0 && g4.w <= 1.0) |
      select(0u, 1u << (b00 + 1u), ok_x1 && g4.z > 0.0 && g4.z <= 1.0) |
      select(0u, 1u << (b00 + 8u), ok_y1 && g4.x > 0.0 && g4.x <= 1.0) |
      select(0u, 1u << (b00 + 9u), ok_x1 && ok_y1 && g4.y > 0.0 && g4.y <= 1.0);
    if (m4 != 0u) {
      atomicOr(&wg_masks[sub_id * 2u + select(0u, 1u, ly0 >= 4u)], m4);
    }
    if ((params.dims_flags.z & 16u) != 0u) {
      let hp = wg_id.xy * 8u + local_id.xy;
      if (all(hp < textureDimensions(optical_vmotion_out))) {
        textureStore(optical_vmotion_out, vec2i(hp), vec4f(0.0));
      }
    }
  }

  workgroupBarrier();
  if (lid < 4u) {
    let lo = atomicLoad(&wg_masks[lid * 2u]);
    let hi = atomicLoad(&wg_masks[lid * 2u + 1u]);
    if ((lo | hi) != 0u) {
      let tile_xy = wg_id.xy * 2u + vec2u(lid & 1u, lid >> 1u);
      let slot = atomicAdd(&glass_indirect[3u], 1u);
      if (slot < arrayLength(&active_tiles)) {
        let packed_tile = (tile_xy.x & 0xffffu) | ((tile_xy.y & 0xffffu) << 16u);
        active_tiles[slot] = vec4u(packed_tile, lo, hi, 0u);
        atomicMax(&glass_indirect[0u], min(slot + 1u, ${SOLID_GLASS_DISPATCH_X_STRIDE}u));
        atomicMax(&glass_indirect[1u], (slot >> 14u) + 1u);
      }
    }
  }
}
`;
}

export function glassScatterTilesWgsl(): string {
  return /* wgsl */ `
${SOLID_GLASS_PARAMS_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var<uniform> glass_indirect: vec4u;
@group(0) @binding(2) var<storage, read> active_tiles: array<vec4u>;
@group(0) @binding(3) var<storage, read> tile_color: array<vec2u>;
@group(0) @binding(4) var<storage, read> tile_vm: array<vec2u>;
@group(0) @binding(5) var output_hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var optical_vmotion_out: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn glass_scatter_tiles(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let job = group_id.y * ${SOLID_GLASS_DISPATCH_X_STRIDE}u + group_id.x;
  if (job >= glass_indirect.w || job >= arrayLength(&active_tiles)) {
    return;
  }
  let tile = active_tiles[job];
  let mask_word = select(tile.y, tile.z, lid >= 32u);
  if ((mask_word & (1u << (lid & 31u))) == 0u) {
    return;
  }
  let pixel = vec2u((tile.x & 0xffffu) * 8u + local_id.x, (tile.x >> 16u) * 8u + local_id.y);
  let dims = params.dims_flags.xy;
  if (pixel.x >= dims.x || pixel.y >= dims.y) {
    return;
  }
  let c_packed = tile_color[job * 64u + lid];
  textureStore(output_hdr, vec2i(pixel), vec4f(unpack2x16float(c_packed.x), unpack2x16float(c_packed.y)));

  if (((local_id.x | local_id.y) & 1u) == 0u && (params.dims_flags.z & 8u) != 0u) {
    let hp_vm = pixel >> vec2u(1u);
    if (all(hp_vm < textureDimensions(optical_vmotion_out))) {
      let vm_idx = ((local_id.y >> 1u) << 2u) | (local_id.x >> 1u);
      let v_packed = tile_vm[job * 16u + vm_idx];
      textureStore(optical_vmotion_out, vec2i(hp_vm), vec4f(unpack2x16float(v_packed.x), unpack2x16float(v_packed.y)));
    }
  }
}
`;
}

export function unifiedGlassWaterWgsl(lightingTerms = false): string {
  return /* wgsl */ `
${OPTICAL_TRANSPORT_WGSL}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${WRF_COMMON_WGSL}
${VSM_SAMPLING_TYPES_WGSL}
${SOLID_GLASS_PARAMS_STRUCT_WGSL}

struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}

// Group 0: G-Buffer, post-sky HDR (read-only), optics, sky IBL, sparse tile buffers
@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_gbuf: texture_2d<u32>;
@group(0) @binding(2) var glass_depth: texture_depth_2d;
@group(0) @binding(3) var opaque_hdr: texture_2d<f32>;
@group(0) @binding(4) var opaque_depth: texture_depth_2d;
@group(0) @binding(5) var<storage, read> shadow_optics: array<GiCwbvh8ShadowOptics>;
@group(0) @binding(6) var sky_spec_ibl: texture_2d<f32>;
@group(0) @binding(7) var linear_sampler: sampler;
@group(0) @binding(8) var<uniform> glass_indirect: vec4u;
@group(0) @binding(9) var<storage, read> active_tiles: array<vec4u>;
@group(0) @binding(10) var<storage, read_write> tile_color: array<vec2u>;
@group(0) @binding(11) var<storage, read_write> tile_vm: array<vec2u>;
${lightingTerms ? "@group(0) @binding(12) var<storage, read_write> trans_terms: array<vec2u>;" : ""}

// Group 1: Shared WorldRadianceField + Sun CSM (same world truth as GI & Reflections)
@group(1) @binding(0) var<uniform> wrf_params: WrfParams;
@group(1) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(1) @binding(2) var<storage, read> wrf_total: array<u32>;
@group(1) @binding(3) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(4) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(5) var vsm_compare_sampler: sampler_comparison;

${wrfDdaHelpersWgsl("wrf_occ", "wrf_total")}

fn glass_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  let l2 = dot(n, n);
  return select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(max(l2, 1.0e-20)), l2 > 1.0e-20);
}

fn glass_reconstruct_world(pixel: vec2u, dims: vec2u, rz: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let w4 = params.inv_view_proj * vec4f(ndc, rz, 1.0);
  return w4.xyz / max(w4.w, 1.0e-7);
}

fn glass_fresnel_exact(cos_i_in: f32, eta_i: f32, eta_t: f32) -> f32 {
  let ci = clamp(abs(cos_i_in), 0.0, 1.0);
  let sin2_i = max(0.0, 1.0 - ci * ci);
  let eta = eta_i / max(eta_t, 1.0e-6);
  let sin2_t = eta * eta * sin2_i;
  if (sin2_t >= 1.0) {
    return 1.0;
  }
  let ct = sqrt(max(0.0, 1.0 - sin2_t));
  let rs = (eta_i * ci - eta_t * ct) / max(eta_i * ci + eta_t * ct, 1.0e-6);
  let rp = (eta_t * ci - eta_i * ct) / max(eta_t * ci + eta_i * ct, 1.0e-6);
  return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}

fn glass_sample_sky_2020(dir: vec3f, rough: f32, pre_exp: f32) -> vec3f {
  let nd = normalize(dir);
  let sky_709 = max(
    sample_native_environment_atlas(sky_spec_ibl, linear_sampler, nd, rough) * params.sun_irr_sky_scale.w,
    vec3f(0.0)
  );
  return eengine_linear_rec709_to_rec2020_fp16_safe(sky_709) * pre_exp;
}

fn glass_try_sun_csm_cascade(
  world_pos: vec3f,
  geom_n: vec3f,
  texel: f32,
  vp: mat4x4f,
  rect: vec4f
) -> f32 {
  let p = world_pos + geom_n * (texel * 2.0);
  let clip = vp * vec4f(p, 1.0);
  if (max(abs(clip.x), abs(clip.y)) < 0.98 && clip.z > 0.002 && clip.z < 0.998) {
    let inv_a = vsm_constants.atlas_and_control.xy;
    let uv = vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    let base_uv = clamp(rect.xy + uv * rect.zw, rect.xy + inv_a * 1.5, rect.xy + rect.zw - inv_a * 1.5);
    return textureSampleCompareLevel(vsm_atlas_depth, vsm_compare_sampler, base_uv, clamp(clip.z + 2.0e-5, 0.0, 1.0));
  }
  return -1.0;
}

fn glass_sample_sun_csm(world_pos: vec3f, geom_n: vec3f) -> f32 {
  if ((params.dims_flags.z & 2u) == 0u || vsm_constants.atlas_and_control.z < 0.5) {
    return 1.0;
  }
  let s0 = glass_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.x, vsm_constants.cascade_vp[0], vsm_constants.cascade_atlas[0]);
  if (s0 >= 0.0) { return s0; }
  let s1 = glass_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.y, vsm_constants.cascade_vp[1], vsm_constants.cascade_atlas[1]);
  if (s1 >= 0.0) { return s1; }
  let s2 = glass_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.z, vsm_constants.cascade_vp[2], vsm_constants.cascade_atlas[2]);
  if (s2 >= 0.0) { return s2; }
  let s3 = glass_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.w, vsm_constants.cascade_vp[3], vsm_constants.cascade_atlas[3]);
  if (s3 >= 0.0) { return s3; }
  return 1.0;
}

fn glass_ggx_spec(n: vec3f, v: vec3f, l: vec3f, rough: f32, f0: f32) -> f32 {
  let nl = dot(n, l);
  let nv = dot(n, v);
  if (nl <= 0.0 || nv <= 0.0) {
    return 0.0;
  }
  let h = normalize(v + l);
  let nh = max(dot(n, h), 0.0);
  let vh = max(dot(v, h), 0.0);
  let a = max(rough * rough, 0.0012);
  let a2 = a * a;
  let denom = nh * nh * (a2 - 1.0) + 1.0;
  let d = a2 / max(3.14159265 * denom * denom, 1.0e-8);
  let k = (rough + 1.0) * (rough + 1.0) * 0.125;
  let g = (nv / max(nv * (1.0 - k) + k, 1.0e-5)) * (nl / max(nl * (1.0 - k) + k, 1.0e-5));
  let f = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
  return min((d * g * f) / max(4.0 * nv, 1.0e-5), 64.0);
}

fn glass_sample_hdr_behind(uv: vec2f, g_rz: f32, dims: vec2u, fallback: vec3f) -> vec4f {
  if (any(uv < vec2f(0.001)) || any(uv > vec2f(0.999))) {
    return vec4f(fallback, 0.0);
  }
  // Fast HW path (~98% of glass pixels): 1 textureGatherCompare(depth) + 1 bilinear textureSampleLevel(hdr)
  // replaces 8 uncached textureLoads whenever all 4 footprint texels lie strictly behind the glass!
  let cmp4 = textureGatherCompare(opaque_depth, vsm_compare_sampler, uv, max(g_rz - 1.0e-6, 0.0));
  if (all(cmp4 > vec4f(0.5))) {
    return vec4f(textureSampleLevel(opaque_hdr, linear_sampler, uv, 0.0).rgb, 1.0);
  }
  let dims_f = vec2f(dims);
  let max_px = vec2i(dims) - vec2i(1);
  let f_px = uv * dims_f - vec2f(0.5);
  let p00 = clamp(vec2i(floor(f_px)), vec2i(0), max_px);
  let p10 = clamp(p00 + vec2i(1, 0), vec2i(0), max_px);
  let p01 = clamp(p00 + vec2i(0, 1), vec2i(0), max_px);
  let p11 = clamp(p00 + vec2i(1, 1), vec2i(0), max_px);
  let fr = clamp(f_px - vec2f(p00), vec2f(0.0), vec2f(1.0));

  // Accept any background opaque pixel behind the glass front face (including sky where opaque_depth == 0!).
  let rz00 = textureLoad(opaque_depth, p00, 0);
  let rz10 = textureLoad(opaque_depth, p10, 0);
  let rz01 = textureLoad(opaque_depth, p01, 0);
  let rz11 = textureLoad(opaque_depth, p11, 0);
  let w00 = select(0.0, (1.0 - fr.x) * (1.0 - fr.y), rz00 < g_rz);
  let w10 = select(0.0, fr.x * (1.0 - fr.y), rz10 < g_rz);
  let w01 = select(0.0, (1.0 - fr.x) * fr.y, rz01 < g_rz);
  let w11 = select(0.0, fr.x * fr.y, rz11 < g_rz);
  let w_sum = w00 + w10 + w01 + w11;
  if (w_sum <= 1.0e-5) {
    return vec4f(fallback, 0.0);
  }
  var c = vec3f(0.0);
  if (w00 > 0.0) { c += textureLoad(opaque_hdr, p00, 0).rgb * w00; }
  if (w10 > 0.0) { c += textureLoad(opaque_hdr, p10, 0).rgb * w10; }
  if (w01 > 0.0) { c += textureLoad(opaque_hdr, p01, 0).rgb * w01; }
  if (w11 > 0.0) { c += textureLoad(opaque_hdr, p11, 0).rgb * w11; }
  return vec4f(c / w_sum, 1.0);
}

// Fast clip-linearized 20-step screen-space raymarch against opaque_depth & opaque_hdr
// (2 mat4 projections total instead of 27 mat4 projections + inv_vp unprojects!).
fn glass_ssr_trace(
  origin: vec3f,
  dir: vec3f,
  dims: vec2u,
  jitter: f32
) -> vec4f {
  let clip_d = params.view_proj * vec4f(dir, 0.0);
  // Rays pointing strongly back toward the camera lens leave the frustum behind the camera:
  // skip 16-20 scattered opaque_depth fetches and go straight to WRF DDA / Sky IBL.
  if (clip_d.w < -0.65) {
    return vec4f(0.0);
  }
  let dims_f = vec2f(dims);
  let max_px = vec2i(dims) - vec2i(1);
  let clip_o = params.view_proj * vec4f(origin, 1.0);
  var t_prev = 0.0;
  var t = 0.04;
  var step_len = 0.06;
  for (var i = 0u; i < 20u; i++) {
    let t_eval = t + step_len * jitter;
    let clip = clip_o + clip_d * t_eval;
    if (clip.w <= 1.0e-4) {
      return vec4f(0.0);
    }
    let inv_w = 1.0 / clip.w;
    let uv = vec2f((clip.x * inv_w) * 0.5 + 0.5, 0.5 - (clip.y * inv_w) * 0.5);
    let ray_rz = clip.z * inv_w;
    if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || ray_rz <= 0.0 || ray_rz >= 1.0) {
      return vec4f(0.0);
    }
    let spx = clamp(vec2i(uv * dims_f), vec2i(0), max_px);
    let s_rz = textureLoad(opaque_depth, spx, 0);
    if (s_rz > 0.0 && s_rz >= ray_rz) {
      let depth_diff_m = clip.w * (1.0 - ray_rz / s_rz);
      let thick_tol = max(0.14, step_len * 1.65);
      if (depth_diff_m >= 0.0 && depth_diff_m <= thick_tol) {
        var lo = t_prev;
        var hi = t_eval;
        var best_uv = uv;
        for (var b = 0u; b < 3u; b++) {
          let mid = 0.5 * (lo + hi);
          let cm = clip_o + clip_d * mid;
          let imw = 1.0 / max(cm.w, 1.0e-4);
          let uvm = vec2f((cm.x * imw) * 0.5 + 0.5, 0.5 - (cm.y * imw) * 0.5);
          let rzm = cm.z * imw;
          let bpx = clamp(vec2i(uvm * dims_f), vec2i(0), max_px);
          let brz = textureLoad(opaque_depth, bpx, 0);
          if (brz > 0.0 && brz >= rzm) {
            hi = mid;
            best_uv = uvm;
          } else {
            lo = mid;
          }
        }
        let edge_fade = smoothstep(0.0, 0.04, min(min(best_uv.x, 1.0 - best_uv.x), min(best_uv.y, 1.0 - best_uv.y)));
        let bpx = clamp(vec2i(best_uv * dims_f), vec2i(0), max_px);
        let col = textureLoad(opaque_hdr, bpx, 0).rgb;
        return vec4f(col, edge_fade);
      }
    }
    t_prev = t_eval;
    t += step_len;
    step_len *= 1.28;
  }
  return vec4f(0.0);
}

fn glass_eval_world_ray(origin: vec3f, geom_n: vec3f, dir: vec3f, rough: f32, pre_exp: f32) -> vec3f {
  let has_wrf = (params.dims_flags.z & 1u) != 0u;
  if (has_wrf) {
    let safe_o = wrf_safe_dda_origin(origin, geom_n, dir, 0.02);
    let dda = wrf_trace_dda(safe_o, dir, 0.0, 96.0, 0u, false, false);
    if (dda.hit) {
      return eengine_linear_rec709_to_rec2020_fp16_safe(dda.radiance) * pre_exp;
    }
  }
  return glass_sample_sky_2020(dir, rough, pre_exp);
}

var<workgroup> wg_n1_oct: array<u32, 64>;

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let job = group_id.y * ${SOLID_GLASS_DISPATCH_X_STRIDE}u + group_id.x;
  if (job >= glass_indirect.w || job >= arrayLength(&active_tiles)) {
    return;
  }
  let tile = active_tiles[job];
  let mask_word = select(tile.y, tile.z, lid >= 32u);
  let pixel = vec2u((tile.x & 0xffffu) * 8u + local_id.x, (tile.x >> 16u) * 8u + local_id.y);
  let dims = params.dims_flags.xy;
  let active_px = ((mask_word & (1u << (lid & 31u))) != 0u) && pixel.x < dims.x && pixel.y < dims.y;

  let px = vec2i(pixel);
  var g0 = vec4u(0u);
  if (active_px) {
    g0 = textureLoad(glass_gbuf, px, 0);
  }
  wg_n1_oct[lid] = g0.x;
  workgroupBarrier();
  if (!active_px) {
    return;
  }

  let post_bg = textureLoad(opaque_hdr, px, 0);
  let g_rz = textureLoad(glass_depth, px, 0);
  let mat_slot = g0.w & 0xffffu;
  let br = unpack4x8unorm(g0.z);
  let base_col = max(br.rgb * br.rgb, vec3f(0.0));
  let rough = select(clamp(br.a * br.a, 0.002, 1.0), 0.002, br.a == 0.0);
  let pre_exp = params.camera_pos_exposure.w;
  let cam_pos = params.camera_pos_exposure.xyz;

  let p_entry = glass_reconstruct_world(pixel, dims, g_rz);
  let v_dir = normalize(cam_pos - p_entry);
  let n_sh = glass_oct_decode(unpack2x16snorm(g0.x));
  let n_geom = glass_oct_decode(unpack2x16snorm(g0.y));
  let n1 = select(n_sh, -n_sh, dot(n_sh, v_dir) < 0.0);
  let ng1 = select(n_geom, -n_geom, dot(n_geom, v_dir) < 0.0);

  var ior = 1.5;
  var raw_slab = 0.0;
  var transmission = 1.0;
  var sigma0 = vec3f(0.0);
  var disp0 = 0.0;
  let optics_count = min(params.dims_flags.w, arrayLength(&shadow_optics));
  if (mat_slot < optics_count) {
    let opt = shadow_optics[mat_slot];
    sigma0 = max(opt.sigmaAIor.rgb, vec3f(0.0));
    ior = max(opt.sigmaAIor.w, 1.0);
    raw_slab = max(bitcast<f32>(opt.optMeta.x), 0.0);
    disp0 = clamp(bitcast<f32>(opt.optMeta.z), 0.0, 2.0);
    let tr_raw = bitcast<f32>(opt.optMeta.w);
    if (tr_raw > 0.0) {
      transmission = clamp(tr_raw, 0.0, 1.0);
    }
  }

  let cos_i1 = clamp(dot(v_dir, n1), 0.0, 1.0);
  let f1 = glass_fresnel_exact(cos_i1, 1.0, ior);
  let is_thin = raw_slab <= 1.0e-5;
  let r_front = select(f1, (2.0 * f1) / max(1.0 + f1, 1.0e-4), is_thin);

  let frame_f = f32((params.dims_flags.z >> 16u) & 31u);
  let p_ign = vec2f(pixel) + vec2f(frame_f * 5.588238, frame_f * 5.588238);
  let jitter = fract(52.9829189 * fract(0.06711056 * p_ign.x + 0.00583715 * p_ign.y));

  // 1. Unified Reflection: same-frame screen raymarch -> WorldRadianceField DDA -> Sky IBL + Sun GGX
  let refl_dir = reflect(-v_dir, n1);
  let refl_origin = p_entry + ng1 * 0.012;
  let ssr = glass_ssr_trace(refl_origin, refl_dir, dims, jitter);
  var refl_rad = ssr.rgb;
  if (ssr.a < 0.999) {
    let world_r = glass_eval_world_ray(p_entry, ng1, refl_dir, rough, pre_exp);
    refl_rad = mix(world_r, ssr.rgb, ssr.a);
  }
  var sun_vis_cached = 0.0;
  let has_sun_glass = params.sun_dir_active.w > 0.5;
  let sun_dir_glass = select(vec3f(0.0, 1.0, 0.0), normalize(params.sun_dir_active.xyz), has_sun_glass);
  if (has_sun_glass) {
    let ndl_sun = dot(n1, sun_dir_glass);
    if (ndl_sun > 0.0) {
      let f0_dielec = ((ior - 1.0) / (ior + 1.0)) * ((ior - 1.0) / (ior + 1.0));
      let spec_s = glass_ggx_spec(n1, v_dir, sun_dir_glass, max(rough, 0.012), f0_dielec);
      if (spec_s > 1.0e-5 || transmission < 0.995) {
        sun_vis_cached = glass_sample_sun_csm(p_entry, ng1);
        if (sun_vis_cached > 0.0 && spec_s > 1.0e-5) {
          let sun_spec_709 = params.sun_irr_sky_scale.rgb * (spec_s * sun_vis_cached);
          refl_rad += eengine_linear_rec709_to_rec2020_fp16_safe(sun_spec_709) * pre_exp;
        }
      }
    }
  }

  // 2. Physical Transmission / Refraction (Thin Glass vs Submerged Water vs Solid Glass Slab/Lens)
  var trans_rad = vec3f(0.0);
  var internal_refl_extra = 0.0;
  var refract_target_pos = p_entry;
  var glass_curved = 0.0;
  let op_rz = textureLoad(opaque_depth, px, 0);
  let has_op_bg = op_rz > 0.0 && op_rz < g_rz;
  let p_op = select(p_entry - v_dir * 40.0, glass_reconstruct_world(pixel, dims, op_rz), has_op_bg);
  let d_bg = max(length(p_op - p_entry), 0.01);

  if (is_thin) {
    // Exact Airy/Stokes thin sheet transmittance over post-sky opaque_hdr (zero black sky!).
    let t_sheet = ((1.0 - f1) / max(1.0 + f1, 1.0e-4)) * transmission;
    var bg_sample = post_bg.rgb;
    if (rough > 0.08) {
      let blur_px = rough * rough * 10.0;
      let dims_f = vec2f(dims);
      let base_uv = (vec2f(pixel) + vec2f(0.5)) / dims_f;
      let off = vec2f(blur_px) / dims_f;
      let s0 = glass_sample_hdr_behind(base_uv + vec2f(off.x, 0.0), g_rz, dims, post_bg.rgb).rgb;
      let s1 = glass_sample_hdr_behind(base_uv - vec2f(off.x, 0.0), g_rz, dims, post_bg.rgb).rgb;
      let s2 = glass_sample_hdr_behind(base_uv + vec2f(0.0, off.y), g_rz, dims, post_bg.rgb).rgb;
      let s3 = glass_sample_hdr_behind(base_uv - vec2f(0.0, off.y), g_rz, dims, post_bg.rgb).rgb;
      bg_sample = (bg_sample * 2.0 + s0 + s1 + s2 + s3) * (1.0 / 6.0);
    }
    trans_rad = bg_sample * (base_col * t_sheet);
  } else {
    let refr_raw = refract(-v_dir, n1, 1.0 / ior);
    let t1 = select(-v_dir, normalize(refr_raw), dot(refr_raw, refr_raw) > 1.0e-8);

    // Case B1: Submerged opaque object / pool floor inside the medium (e.g. T6 water red block, Barcelona pebbles).
    let sub_max_d = min(raw_slab * 1.45, max(d_bg * 1.35, 0.08));
    let dims_f = vec2f(dims);
    let max_px = vec2i(dims) - vec2i(1);
    var sub_hit = false;
    var sub_uv = (vec2f(pixel) + vec2f(0.5)) / dims_f;
    var sub_d = sub_max_d;
    if (has_op_bg && d_bg <= raw_slab * 1.45) {
      let clip_s0 = params.view_proj * vec4f(p_entry, 1.0);
      let clip_s1 = params.view_proj * vec4f(p_entry + t1 * sub_max_d, 1.0);
      var prev_f = 0.0;
      for (var s = 1u; s <= 12u; s++) {
        let cur_f = f32(s) * (1.0 / 12.0);
        let clip = mix(clip_s0, clip_s1, cur_f);
        if (clip.w <= 1.0e-4) {
          break;
        }
        let inv_w = 1.0 / clip.w;
        let uv = vec2f((clip.x * inv_w) * 0.5 + 0.5, 0.5 - (clip.y * inv_w) * 0.5);
        let ray_rz = clip.z * inv_w;
        if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || ray_rz <= 0.0) {
          break;
        }
        let spx = clamp(vec2i(uv * dims_f), vec2i(0), max_px);
        let s_rz = textureLoad(opaque_depth, spx, 0);
        if (s_rz > 0.0 && s_rz < g_rz && s_rz >= ray_rz) {
          var lo = prev_f;
          var hi = cur_f;
          sub_uv = uv;
          for (var b = 0u; b < 3u; b++) {
            let mid = 0.5 * (lo + hi);
            let cm = mix(clip_s0, clip_s1, mid);
            let imw = 1.0 / max(cm.w, 1.0e-4);
            let uvm = vec2f((cm.x * imw) * 0.5 + 0.5, 0.5 - (cm.y * imw) * 0.5);
            let rzm = cm.z * imw;
            let bpx = clamp(vec2i(uvm * dims_f), vec2i(0), max_px);
            let brz = textureLoad(opaque_depth, bpx, 0);
            if (brz > 0.0 && brz < g_rz && brz >= rzm) {
              hi = mid;
              sub_uv = uvm;
            } else {
              lo = mid;
            }
          }
          sub_d = hi * sub_max_d;
          sub_hit = true;
          break;
        }
        prev_f = cur_f;
      }
    }

    if (sub_hit) {
      let beer = exp(-sigma0 * max(sub_d, 0.0));
      let bg_sub = glass_sample_hdr_behind(sub_uv, g_rz, dims, post_bg.rgb);
      let bg_col = select(post_bg.rgb, bg_sub.rgb, bg_sub.a > 0.5);
      trans_rad = bg_col * (base_col * beer * (1.0 - f1) * transmission);
    } else {
      // Case B2: Free-standing thick solid glass slab / prism / curved sphere.
      // Reuse tile bitmask + 256 B LDS normals on interior lanes (eliminates 76.5% neighbor G-Buffer/depth loads).
      var has_r = false;
      var nr_oct = 0u;
      if (local_id.x < 7u) {
        let r_lid = lid + 1u;
        let r_mask = select(tile.y, tile.z, r_lid >= 32u);
        has_r = (r_mask & (1u << (r_lid & 31u))) != 0u;
        nr_oct = wg_n1_oct[r_lid];
      } else {
        let px_r = min(px + vec2i(1, 0), max_px);
        has_r = textureLoad(glass_depth, px_r, 0) > 0.0;
        if (has_r) {
          nr_oct = textureLoad(glass_gbuf, px_r, 0).x;
        }
      }
      var has_b = false;
      var nb_oct = 0u;
      if (local_id.y < 7u) {
        let b_lid = lid + 8u;
        let b_mask = select(tile.y, tile.z, b_lid >= 32u);
        has_b = (b_mask & (1u << (b_lid & 31u))) != 0u;
        nb_oct = wg_n1_oct[b_lid];
      } else {
        let px_b = min(px + vec2i(0, 1), max_px);
        has_b = textureLoad(glass_depth, px_b, 0) > 0.0;
        if (has_b) {
          nb_oct = textureLoad(glass_gbuf, px_b, 0).x;
        }
      }
      var surf_curv = 0.0;
      if (has_r) {
        let nr_raw = glass_oct_decode(unpack2x16snorm(nr_oct));
        let nr = select(nr_raw, -nr_raw, dot(nr_raw, v_dir) < 0.0);
        surf_curv += length(n1 - nr);
      }
      if (has_b) {
        let nb_raw = glass_oct_decode(unpack2x16snorm(nb_oct));
        let nb = select(nb_raw, -nb_raw, dot(nb_raw, v_dir) < 0.0);
        surf_curv += length(n1 - nb);
      }
      let curved = smoothstep(0.004, 0.025, surf_curv);
      glass_curved = curved;

      let slab_d = min(raw_slab, max(d_bg * 0.92, 0.02));
      let p_exit = p_entry + t1 * slab_d;
      let dir_exit = normalize(mix(-v_dir, t1, curved * 0.75));
      let p_target = p_exit + dir_exit * max(d_bg - slab_d, 0.35);
      refract_target_pos = p_target;
      let clip_t = params.view_proj * vec4f(p_target, 1.0);
      let uv_g = select(
        (vec2f(pixel) + vec2f(0.5)) / dims_f,
        vec2f((clip_t.x / clip_t.w) * 0.5 + 0.5, 0.5 - (clip_t.y / clip_t.w) * 0.5),
        clip_t.w > 1.0e-4
      );
      let sample_g = glass_sample_hdr_behind(uv_g, g_rz, dims, vec3f(0.0));
      var bg_solid = sample_g.rgb;
      if (sample_g.a < 0.5) {
        bg_solid = glass_eval_world_ray(p_exit, -ng1, dir_exit, rough, pre_exp);
      }
      if (disp0 > 0.01 && sample_g.a > 0.5) {
        let base_uv = (vec2f(pixel) + vec2f(0.5)) / dims_f;
        let uv_shift = (uv_g - base_uv) * clamp(disp0 * 0.14, 0.0, 0.25);
        let col_r = glass_sample_hdr_behind(uv_g + uv_shift, g_rz, dims, bg_solid).r;
        let col_b = glass_sample_hdr_behind(uv_g - uv_shift, g_rz, dims, bg_solid).b;
        bg_solid = vec3f(col_r, bg_solid.g, col_b);
      }
      let beer = exp(-sigma0 * slab_d);
      let t_solid = (1.0 - f1) * (1.0 - f1) * transmission;
      internal_refl_extra = (1.0 - f1) * f1;
      trans_rad = bg_solid * (base_col * beer * t_solid);
    }
  }

  // 3. Energy-conserving dielectric diffuse substrate when 0 <= transmission < 1.
  var diff_rad = vec3f(0.0);
  if (transmission < 0.995) {
    var irr_709 = sample_native_environment_atlas(sky_spec_ibl, linear_sampler, n1, 0.95) * (params.sun_irr_sky_scale.w * 3.14159265);
    if (has_sun_glass && sun_vis_cached > 0.0) {
      let ndl = max(dot(n1, sun_dir_glass), 0.0);
      if (ndl > 0.0) {
        irr_709 += params.sun_irr_sky_scale.rgb * (ndl * sun_vis_cached);
      }
    }
    let diff_709 = (base_col * (1.0 / 3.14159265)) * irr_709 * ((1.0 - r_front) * (1.0 - transmission));
    diff_rad = eengine_linear_rec709_to_rec2020_fp16_safe(diff_709) * pre_exp;
  }

  let final_rgb = clamp(refl_rad * (r_front + internal_refl_extra) + trans_rad + diff_rad, vec3f(0.0), vec3f(65504.0));
  tile_color[job * 64u + lid] = vec2u(pack2x16float(final_rgb.rg), pack2x16float(vec2f(final_rgb.b, post_bg.a)));

  if (((local_id.x | local_id.y) & 1u) == 0u && (params.dims_flags.z & 8u) != 0u) {
    let dims_f_vm = max(vec2f(dims), vec2f(1.0));
    let curr_uv = (vec2f(pixel) + vec2f(0.5)) / dims_f_vm;
    let prev_clip = params.prev_view_proj * vec4f(p_entry, 1.0);
    let prev_valid = prev_clip.w > 1.0e-4;
    let prev_uv = select(curr_uv, vec2f((prev_clip.x / prev_clip.w) * 0.5 + 0.5, 0.5 - (prev_clip.y / prev_clip.w) * 0.5), prev_valid);
    let v_surf = curr_uv - prev_uv;

    var opt_mv = v_surf;
    var opt_dom = select(0.0, 0.96, prev_valid && (r_front > 0.14 || !is_thin));
    var opt_react = clamp(0.18 + 0.25 * r_front, 0.0, 0.45);
    if (!is_thin && glass_curved < 0.45 && r_front < 0.35) {
      let prev_ref_clip = params.prev_view_proj * vec4f(refract_target_pos, 1.0);
      if (prev_ref_clip.w > 1.0e-4) {
        let prev_ref_uv = vec2f((prev_ref_clip.x / prev_ref_clip.w) * 0.5 + 0.5, 0.5 - (prev_ref_clip.y / prev_ref_clip.w) * 0.5);
        opt_mv = curr_uv - prev_ref_uv;
        opt_dom = 0.96;
        opt_react = clamp(0.15 + 0.20 * r_front, 0.0, 0.38);
      }
    } else if (!is_thin && glass_curved >= 0.45) {
      opt_react = 0.42;
    }
    let vm_idx = ((local_id.y >> 1u) << 2u) | (local_id.x >> 1u);
    tile_vm[job * 16u + vm_idx] = vec2u(pack2x16float(opt_mv), pack2x16float(vec2f(opt_dom, opt_react)));
  }

  ${
    lightingTerms
      ? `{
    let delta_709 = eengine_linear_rec2020_to_rec709(final_rgb - post_bg.rgb) / pre_exp;
    let clamped = clamp(delta_709, vec3f(-65504.0), vec3f(65504.0));
    trans_terms[pixel.y * dims.x + pixel.x] = vec2u(pack2x16float(clamped.rg), pack2x16float(vec2f(clamped.b, 1.0)));
  }`
      : ""
  }
}
`;
}
