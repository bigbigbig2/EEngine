/**
 * Unified Cached Local Shadow Atlas Sampling & Dedicated High-Occupancy Resolve WGSL.
 *
 * Replaces legacy 1,061-line virtual page-table local VSM sampling with direct, zero-page-table
 * lookups into the shared 4096x4096 depth32float atlas using hardware Reverse-Z
 * `greater-equal` linear comparison (`textureSampleCompareLevel`).
 *
 * Two consumers share the exact same single-load projection & perspective FOV-aware bias math:
 *   1. `localShadowMaskResolveWgsl()`: dedicated 1-bind-group, ~28-VGPR, 100%-occupancy compute
 *      pass (`LocalShadow/Atlas-PCF-Resolve`) resolving up to 16 shadowed local lights into a
 *      packed `rgba32uint` mask (8 bits/light) with LDS header preloading and early range/backface/
 *      frustum culling — eliminating Turing register spills inside deferred LTC/OpenPBR lighting.
 *   2. `vsmLocalSamplingWgsl()`: lightweight inline sampler for forward transparency & fog.
 */
import { LOCAL_VSM_ABI_WGSL } from "../../gpu/GpuLocalVsmAbi.js";
import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW
} from "../deferred_surface_read.js";
import { FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL } from "../../gpu/FinalPixelAbi.js";

export const NATIVE_LOCAL_VSM_SAMPLER_BINDING = 31;

export function localVsmTerminatorTerms(
  ndlGeom: number,
  ndlShading: number,
  dotGeomShading: number
): {
  readonly occluded: boolean;
  readonly horizonVis: number;
  readonly termLiftScale: number;
  readonly blendToShading: number;
} {
  const cosGs = Math.min(1, Math.max(0, dotGeomShading));
  const sinGs = Math.sqrt(Math.max(1 - cosGs * cosGs, 0));
  const maxBackTol = Math.min(0.12, Math.max(0, sinGs * 0.55));
  if (ndlGeom <= -maxBackTol) {
    return { occluded: true, horizonVis: 0, termLiftScale: 0, blendToShading: 0 };
  }
  const edgeHi = Math.max(maxBackTol * 0.5, 0.03);
  let horizonVis = 1.0;
  if (ndlGeom < 0.06) {
    const t = Math.min(1, Math.max(0, (ndlGeom + maxBackTol) / Math.max(edgeHi + maxBackTol, 1e-6)));
    horizonVis = t * t * (3 - 2 * t);
  }
  const termGap = Math.max(ndlShading - ndlGeom, 0);
  return {
    occluded: false,
    horizonVis,
    termLiftScale: Math.min(1.25, Math.max(0, termGap * 1.6)),
    blendToShading: Math.min(1, Math.max(0, termGap * 2.5)) * 0.5
  };
}

const LOCAL_SHADOW_CORE_HELPERS_WGSL = /* wgsl */ `
const LOCAL_SHADOW_VOGEL_4 = array<vec2f, 4>(
  vec2f(0.3536, 0.0000),
  vec2f(-0.4516, 0.4142),
  vec2f(0.0698, -0.7876),
  vec2f(0.5869, 0.7433)
);

const LOCAL_SHADOW_VOGEL_6 = array<vec2f, 6>(
  vec2f(0.2887, 0.0000),
  vec2f(-0.3687, 0.3382),
  vec2f(0.0570, -0.6431),
  vec2f(0.4792, 0.6069),
  vec2f(-0.8660, -0.1241),
  vec2f(0.6495, -0.7136)
);

fn local_shadow_read_header(light_index: u32) -> LocalVsmLightHeader {
  let count = lighting_ranges.local_shadow_meta.y;
  if (light_index >= count) {
    return LocalVsmLightHeader(vec4u(0u), vec4f(0.0));
  }
  let base = lighting_ranges.local_shadow_meta.x + light_index * LOCAL_VSM_LIGHT_HEADER_WORDS;
  return LocalVsmLightHeader(
    vec4u(
      lighting_directory[base + 0u],
      lighting_directory[base + 1u],
      lighting_directory[base + 2u],
      lighting_directory[base + 3u]
    ),
    vec4f(
      bitcast<f32>(lighting_directory[base + 4u]),
      bitcast<f32>(lighting_directory[base + 5u]),
      bitcast<f32>(lighting_directory[base + 6u]),
      bitcast<f32>(lighting_directory[base + 7u])
    )
  );
}

fn local_shadow_face_light_pos(face_index: u32) -> vec4f {
  let base = lighting_ranges.local_shadow_meta.z + face_index * LOCAL_VSM_FACE_PROJ_WORDS + 16u;
  return vec4f(
    bitcast<f32>(lighting_directory[base + 0u]),
    bitcast<f32>(lighting_directory[base + 1u]),
    bitcast<f32>(lighting_directory[base + 2u]),
    bitcast<f32>(lighting_directory[base + 3u])
  );
}

fn local_shadow_cube_face(dir_from_light: vec3f) -> u32 {
  let a = abs(dir_from_light);
  if (a.x >= a.y && a.x >= a.z) {
    return select(1u, 0u, dir_from_light.x >= 0.0);
  }
  if (a.y >= a.x && a.y >= a.z) {
    return select(3u, 2u, dir_from_light.y >= 0.0);
  }
  return select(5u, 4u, dir_from_light.z >= 0.0);
}

fn local_shadow_sample_face_core(
  face_index: u32,
  world_pos: vec3f,
  geom_normal: vec3f,
  l_dir: vec3f,
  light_radius: f32,
  normal_bias_scale: f32,
  rot_cs: vec2f,
  atlas_dims: vec2f,
  inv_atlas: vec2f,
  tap_count: u32,
  is_rect: bool
) -> f32 {
  let base = lighting_ranges.local_shadow_meta.z + face_index * LOCAL_VSM_FACE_PROJ_WORDS;
  let rect = vec4f(
    bitcast<f32>(lighting_directory[base + 20u]),
    bitcast<f32>(lighting_directory[base + 21u]),
    bitcast<f32>(lighting_directory[base + 22u]),
    bitcast<f32>(lighting_directory[base + 23u])
  );
  if (rect.z <= 0.0 || rect.w <= 0.0) {
    return 1.0;
  }

  let raw_ndl = dot(geom_normal, l_dir);
  if (is_rect && raw_ndl <= 0.02) {
    return 1.0;
  }

  // Single-load face projection matrix (16 words once instead of 35 redundant storage reads).
  let c0 = vec4f(
    bitcast<f32>(lighting_directory[base + 0u]),
    bitcast<f32>(lighting_directory[base + 1u]),
    bitcast<f32>(lighting_directory[base + 2u]),
    bitcast<f32>(lighting_directory[base + 3u])
  );
  let c1 = vec4f(
    bitcast<f32>(lighting_directory[base + 4u]),
    bitcast<f32>(lighting_directory[base + 5u]),
    bitcast<f32>(lighting_directory[base + 6u]),
    bitcast<f32>(lighting_directory[base + 7u])
  );
  let c2 = vec4f(
    bitcast<f32>(lighting_directory[base + 8u]),
    bitcast<f32>(lighting_directory[base + 9u]),
    bitcast<f32>(lighting_directory[base + 10u]),
    bitcast<f32>(lighting_directory[base + 11u])
  );
  let c3 = vec4f(
    bitcast<f32>(lighting_directory[base + 12u]),
    bitcast<f32>(lighting_directory[base + 13u]),
    bitcast<f32>(lighting_directory[base + 14u]),
    bitcast<f32>(lighting_directory[base + 15u])
  );

  let clip0 = c0 * world_pos.x + c1 * world_pos.y + c2 * world_pos.z + c3;
  if (clip0.w <= 1e-4) {
    return 1.0;
  }
  // Early frustum cull (zero texture fetches on out-of-cone SpotLight / out-of-frustum Rect pixels).
  let margin_w = clip0.w * 1.08;
  if (abs(clip0.x) > margin_w || abs(clip0.y) > margin_w || clip0.z < -0.05 * clip0.w) {
    return 1.0;
  }

  let tile_px = max(rect.z * atlas_dims.x, 1.0);
  // Row 0 of VP = f * rightAxis where f = 1 / tan(fovY / 2).
  let tan_half_fov = 1.0 / max(length(vec3f(c0.x, c1.x, c2.x)), 0.05);
  let world_texel = (2.0 * clip0.w * tan_half_fov) / tile_px;
  let ndl = clamp(raw_ndl, 0.0, 1.0);
  let radius_tx = select(
    clamp((light_radius / max(world_texel, 1e-4)) * 0.72, 1.15, 5.25),
    0.0,
    tap_count <= 1u
  );
  let slope_comp = (1.0 - ndl) / max(ndl, 0.22);
  let bias_m = world_texel * (1.25 + normal_bias_scale * 0.75 * (1.0 - ndl) + radius_tx * min(0.55 + 0.35 * slope_comp, 1.65));
  let p_bias = world_pos + geom_normal * bias_m + l_dir * (world_texel * 0.65);

  let clip = c0 * p_bias.x + c1 * p_bias.y + c2 * p_bias.z + c3;
  if (clip.w <= 1e-4) {
    return 1.0;
  }
  let ndc = clip.xyz / clip.w;
  if (abs(ndc.x) > 1.0 || abs(ndc.y) > 1.0 || ndc.z <= 0.0 || ndc.z >= 1.0) {
    return 1.0;
  }

  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let pad = inv_atlas * 1.5;
  let uv_min = rect.xy + pad;
  let uv_max = rect.xy + rect.zw - pad;
  let base_uv = rect.xy + uv * rect.zw;
  let ref_z = clamp(ndc.z + 2.5e-5, 0.0, 1.0);

  if (tap_count <= 1u) {
    return textureSampleCompareLevel(
      vsm_atlas_depth,
      vsm_local_compare_sampler,
      clamp(base_uv, uv_min, uv_max),
      ref_z
    );
  }

  let radius_uv = inv_atlas * radius_tx;
  var vis = 0.0;
  if (tap_count <= 4u) {
    for (var t = 0u; t < 4u; t++) {
      let o = LOCAL_SHADOW_VOGEL_4[t];
      let rot = vec2f(rot_cs.x * o.x - rot_cs.y * o.y, rot_cs.y * o.x + rot_cs.x * o.y) * radius_uv;
      vis += textureSampleCompareLevel(
        vsm_atlas_depth,
        vsm_local_compare_sampler,
        clamp(base_uv + rot, uv_min, uv_max),
        ref_z
      );
    }
    return vis * 0.25;
  }
  for (var t = 0u; t < 6u; t++) {
    let o = LOCAL_SHADOW_VOGEL_6[t];
    let rot = vec2f(rot_cs.x * o.x - rot_cs.y * o.y, rot_cs.y * o.x + rot_cs.x * o.y) * radius_uv;
    vis += textureSampleCompareLevel(
      vsm_atlas_depth,
      vsm_local_compare_sampler,
      clamp(base_uv + rot, uv_min, uv_max),
      ref_z
    );
  }
  return vis * (1.0 / 6.0);
}
`;

/**
 * Dedicated ~28-VGPR, 100%-occupancy compute shader resolving up to 16 shadowed local lights
 * into a packed `rgba32uint` full-res visibility mask (8 bits/light) with LDS header caching.
 */
export function localShadowMaskResolveWgsl(): string {
  const s0 = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.indexOf("struct FinalPixelLightingRanges");
  const s1 = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.indexOf("@group(1) @binding(9)", s0);
  const rangesStruct = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.slice(s0, s1);
  return /* wgsl */ `
struct NativeSurfaceSettings {
  source: vec4u,
  source_payload: vec4u,
  dimensions: vec4u,
  camera_position_exposure: vec4f,
  view_matrix: mat4x4f,
  background: vec4f,
  inverse_view_projection: mat4x4f,
  view_projection: mat4x4f,
}

${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${rangesStruct}
${LOCAL_VSM_ABI_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var depth_tex: texture_depth_2d;
@group(0) @binding(2) var rt2_tex: texture_2d<u32>;
@group(0) @binding(3) var<uniform> lighting_ranges: FinalPixelLightingRanges;
@group(0) @binding(4) var<storage, read> lighting_directory: array<u32>;
@group(0) @binding(5) var vsm_atlas_depth: texture_depth_2d;
@group(0) @binding(6) var vsm_local_compare_sampler: sampler_comparison;
@group(0) @binding(7) var out_mask: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(8) var<storage, read_write> out_tile_lit_mask: array<u32>;

${LOCAL_SHADOW_CORE_HELPERS_WGSL}

struct CachedFaceProj {
  c0: vec4f,
  c1: vec4f,
  c2: vec4f,
  c3: vec4f,
  light_pos_tan: vec4f, // xyz = light pos, w = precomputed tan_half_fov
  atlas_rect: vec4f,
}

// Compact 24-face LDS cache (2.3 KiB, total LDS ~3.4 KiB <= 4 KiB -> 100% TU117 occupancy on Atrium
// while eliminating global 24-word face reloads across shadowed lights on Classroom).
const MAX_LDS_FACES: u32 = 24u;
var<workgroup> wg_hdr: array<LocalVsmLightHeader, 16>;
var<workgroup> wg_light_pos: array<vec4f, 16>; // xyz = light pos, w = cull_r^2
var<workgroup> wg_faces: array<CachedFaceProj, 24>;
var<workgroup> wg_light_count: u32;
var<workgroup> wg_face_count: u32;
var<workgroup> wg_rz: array<f32, 64>;
var<workgroup> wg_rz_min: array<f32, 8>;
var<workgroup> wg_rz_max: array<f32, 8>;
var<workgroup> wg_corner: array<vec3f, 8>;
var<workgroup> wg_tile_light_mask: atomic<u32>;
var<workgroup> wg_quad_lit: array<atomic<u32>, 4>;

fn load_face_from_dir(fi: u32) -> CachedFaceProj {
  let base = lighting_ranges.local_shadow_meta.z + fi * LOCAL_VSM_FACE_PROJ_WORDS;
  let c0 = vec4f(bitcast<f32>(lighting_directory[base + 0u]), bitcast<f32>(lighting_directory[base + 1u]), bitcast<f32>(lighting_directory[base + 2u]), bitcast<f32>(lighting_directory[base + 3u]));
  let c1 = vec4f(bitcast<f32>(lighting_directory[base + 4u]), bitcast<f32>(lighting_directory[base + 5u]), bitcast<f32>(lighting_directory[base + 6u]), bitcast<f32>(lighting_directory[base + 7u]));
  let c2 = vec4f(bitcast<f32>(lighting_directory[base + 8u]), bitcast<f32>(lighting_directory[base + 9u]), bitcast<f32>(lighting_directory[base + 10u]), bitcast<f32>(lighting_directory[base + 11u]));
  let c3 = vec4f(bitcast<f32>(lighting_directory[base + 12u]), bitcast<f32>(lighting_directory[base + 13u]), bitcast<f32>(lighting_directory[base + 14u]), bitcast<f32>(lighting_directory[base + 15u]));
  let tan_half_fov = 1.0 / max(length(vec3f(c0.x, c1.x, c2.x)), 0.05);
  return CachedFaceProj(
    c0,
    c1,
    c2,
    c3,
    vec4f(bitcast<f32>(lighting_directory[base + 16u]), bitcast<f32>(lighting_directory[base + 17u]), bitcast<f32>(lighting_directory[base + 18u]), tan_half_fov),
    vec4f(bitcast<f32>(lighting_directory[base + 20u]), bitcast<f32>(lighting_directory[base + 21u]), bitcast<f32>(lighting_directory[base + 22u]), bitcast<f32>(lighting_directory[base + 23u]))
  );
}

fn get_face(fi: u32, lds_count: u32) -> CachedFaceProj {
  if (fi < lds_count) {
    return wg_faces[fi];
  }
  return load_face_from_dir(fi);
}

fn tile_intersects_face_frustum(fp: CachedFaceProj) -> bool {
  var all_behind = true;
  var all_left = true;
  var all_right = true;
  var all_bottom = true;
  var all_top = true;
  var all_far = true;
  for (var k = 0u; k < 8u; k++) {
    let p = wg_corner[k];
    let clip = fp.c0 * p.x + fp.c1 * p.y + fp.c2 * p.z + fp.c3;
    let mw = clip.w * 1.10;
    if (clip.w > 1e-4) { all_behind = false; }
    if (clip.x >= -mw) { all_left = false; }
    if (clip.x <= mw) { all_right = false; }
    if (clip.y >= -mw) { all_bottom = false; }
    if (clip.y <= mw) { all_top = false; }
    if (clip.z >= -0.05 * clip.w) { all_far = false; }
  }
  return !(all_behind || all_left || all_right || all_bottom || all_top || all_far);
}

fn sample_cached_face(
  fp: CachedFaceProj,
  world_pos: vec3f,
  geom_normal: vec3f,
  l_dir: vec3f,
  light_radius: f32,
  normal_bias_scale: f32,
  rot_cs: vec2f,
  atlas_dims: vec2f,
  inv_atlas: vec2f,
  tap_count: u32,
  is_rect: bool
) -> f32 {
  let rect = fp.atlas_rect;
  if (rect.z <= 0.0 || rect.w <= 0.0) {
    return 1.0;
  }
  let raw_ndl = dot(geom_normal, l_dir);
  if (is_rect && raw_ndl <= 0.02) {
    return 1.0;
  }
  let clip0 = fp.c0 * world_pos.x + fp.c1 * world_pos.y + fp.c2 * world_pos.z + fp.c3;
  if (clip0.w <= 1e-4) {
    return 1.0;
  }
  let margin_w = clip0.w * 1.08;
  if (abs(clip0.x) > margin_w || abs(clip0.y) > margin_w || clip0.z < -0.05 * clip0.w) {
    return 1.0;
  }
  let tile_px = max(rect.z * atlas_dims.x, 1.0);
  let world_texel = (2.0 * clip0.w * fp.light_pos_tan.w) / tile_px;
  let ndl = clamp(raw_ndl, 0.0, 1.0);
  let radius_tx = clamp((light_radius / max(world_texel, 1e-4)) * 0.72, 1.15, 5.25);
  let slope_comp = (1.0 - ndl) / max(ndl, 0.22);
  let bias_m = world_texel * (1.25 + normal_bias_scale * 0.75 * (1.0 - ndl) + radius_tx * min(0.55 + 0.35 * slope_comp, 1.65));
  let p_bias = world_pos + geom_normal * bias_m + l_dir * (world_texel * 0.65);

  let clip = fp.c0 * p_bias.x + fp.c1 * p_bias.y + fp.c2 * p_bias.z + fp.c3;
  if (clip.w <= 1e-4) {
    return 1.0;
  }
  let ndc = clip.xyz / clip.w;
  if (abs(ndc.x) > 1.0 || abs(ndc.y) > 1.0 || ndc.z <= 0.0 || ndc.z >= 1.0) {
    return 1.0;
  }
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let pad = inv_atlas * 1.5;
  let uv_min = rect.xy + pad;
  let uv_max = rect.xy + rect.zw - pad;
  let base_uv = rect.xy + uv * rect.zw;
  let ref_z = clamp(ndc.z + 2.5e-5, 0.0, 1.0);
  let radius_uv = inv_atlas * radius_tx;
  var vis = 0.0;
  if (tap_count <= 4u) {
    for (var t = 0u; t < 4u; t++) {
      let o = LOCAL_SHADOW_VOGEL_4[t];
      let rot = vec2f(rot_cs.x * o.x - rot_cs.y * o.y, rot_cs.y * o.x + rot_cs.x * o.y) * radius_uv;
      vis += textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, clamp(base_uv + rot, uv_min, uv_max), ref_z);
    }
    return vis * 0.25;
  }
  for (var t = 0u; t < 6u; t++) {
    let o = LOCAL_SHADOW_VOGEL_6[t];
    let rot = vec2f(rot_cs.x * o.x - rot_cs.y * o.y, rot_cs.y * o.x + rot_cs.x * o.y) * radius_uv;
    vis += textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, clamp(base_uv + rot, uv_min, uv_max), ref_z);
  }
  return vis * (1.0 / 6.0);
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid == 0u) {
    wg_light_count = min(lighting_ranges.local_shadow_meta.y, 16u);
    wg_face_count = min(lighting_ranges.local_shadow_meta.w, MAX_LDS_FACES);
  }
  if (lid < 4u) {
    atomicStore(&wg_quad_lit[lid], 0u);
  }
  let dims = settings.dimensions.xy;
  let tiles_x = (dims.x + 7u) >> 3u;
  let tiles_y = (dims.y + 7u) >> 3u;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let in_bounds = gid.x < half_dims.x && gid.y < half_dims.y;
  let half_px = vec2i(gid.xy);
  let pixel = min(gid.xy * 2u, dims - vec2u(1u));
  let pixel_i = vec2i(pixel);
  let quad_idx = ((local_id.y >> 2u) << 1u) | (local_id.x >> 2u);

  var rz = 0.0;
  var rt2 = vec2u(0u);
  var valid_receiver = false;
  if (in_bounds) {
    rz = textureLoad(depth_tex, pixel_i, 0);
    if (rz > 0.0 && rz <= 1.0) {
      rt2 = textureLoad(rt2_tex, pixel_i, 0).xy;
      valid_receiver = (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
    }
  }
  wg_rz[lid] = select(-1.0, rz, valid_receiver);

  // Barrier #1: broadcast light/face counts + complete depth tile writes.
  let light_count = workgroupUniformLoad(&wg_light_count);
  let face_count_lds = wg_face_count;
  if (light_count == 0u) {
    if (in_bounds) {
      textureStore(out_mask, half_px, vec4u(0xffffffffu));
    }
    if (lid < 4u) {
      let tx = group_id.x * 2u + (lid & 1u);
      let ty = group_id.y * 2u + (lid >> 1u);
      if (tx < tiles_x && ty < tiles_y) {
        let tidx = ty * tiles_x + tx;
        if (tidx < arrayLength(&out_tile_lit_mask)) {
          out_tile_lit_mask[tidx] = 0xffffu;
        }
      }
    }
    return;
  }
  if (lid < light_count) {
    let hdr = local_shadow_read_header(lid);
    wg_hdr[lid] = hdr;
    let light_type = (hdr.info.w >> 8u) & 0xffu;
    let far_d = max(hdr.params.y, 0.1);
    let light_radius = max(hdr.params.z, 0.02);
    let cull_r = far_d + select(0.0, light_radius * 2.0, light_type == LOCAL_VSM_LIGHT_TYPE_RECT);
    let lpos = select(vec3f(0.0), local_shadow_face_light_pos(hdr.info.x).xyz, hdr.info.y > 0u);
    wg_light_pos[lid] = vec4f(lpos, cull_r * cull_r);
  }
  if (lid < face_count_lds) {
    wg_faces[lid] = load_face_from_dir(lid);
  }
  if (lid < 8u) {
    let rbase = lid * 8u;
    var rmin = 2.0;
    var rmax = -1.0;
    for (var k = 0u; k < 8u; k++) {
      let z = wg_rz[rbase + k];
      if (z > 0.0) {
        rmin = min(rmin, z);
        rmax = max(rmax, z);
      }
    }
    wg_rz_min[lid] = rmin;
    wg_rz_max[lid] = rmax;
  }
  workgroupBarrier();

  // Stage 2C: 8 threads unproject the 8 half-res tile frustum corners (8 inv_vp instead of 64!).
  if (lid < 8u) {
    var zmin = 2.0;
    var zmax = -1.0;
    for (var k = 0u; k < 8u; k++) {
      zmin = min(zmin, wg_rz_min[k]);
      zmax = max(zmax, wg_rz_max[k]);
    }
    if (zmax > 0.0) {
      let cx = select(min(group_id.x * 16u, dims.x - 1u), min(group_id.x * 16u + 15u, dims.x - 1u), (lid & 1u) != 0u);
      let cy = select(min(group_id.y * 16u, dims.y - 1u), min(group_id.y * 16u + 15u, dims.y - 1u), (lid & 2u) != 0u);
      let cz = select(zmin, zmax, (lid & 4u) != 0u);
      wg_corner[lid] = deferred_reconstruct_position(vec2u(cx, cy), dims, cz, settings.inverse_view_projection);
    } else {
      wg_corner[lid] = vec3f(1.0e30);
    }
  }
  workgroupBarrier();

  // Stage 3: Per-tile sphere + lazy shadow-frustum culling across all lights in parallel
  // (0 face-matrix reads for out-of-range lights; drops 4.6 KiB wg_faces LDS bloat for 100% TU117 occupancy).
  if (lid < light_count) {
    let c0 = wg_corner[0];
    let hdr = wg_hdr[lid];
    if (c0.x < 1.0e29 && hdr.info.y > 0u) {
      var tmin = c0;
      var tmax = c0;
      for (var k = 1u; k < 8u; k++) {
        let ck = wg_corner[k];
        tmin = min(tmin, ck);
        tmax = max(tmax, ck);
      }
      let lpos_r2 = wg_light_pos[lid];
      let cl_p = clamp(lpos_r2.xyz, tmin, tmax);
      let td = cl_p - lpos_r2.xyz;
      var alive = dot(td, td) < lpos_r2.w;
      if (alive && hdr.info.y == 1u) {
        alive = tile_intersects_face_frustum(get_face(hdr.info.x, face_count_lds));
      }
      if (alive) {
        atomicOr(&wg_tile_light_mask, 1u << lid);
      }
    }
  }
  workgroupBarrier();

  let tile_mask = atomicLoad(&wg_tile_light_mask);
  var lit_bits = 0u;
  if (in_bounds) {
    if (!valid_receiver || tile_mask == 0u) {
      textureStore(out_mask, half_px, vec4u(0xffffffffu));
      if (rz > 0.0 && rz <= 1.0) {
        lit_bits = 0xffffu;
      }
    } else {
      let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
      let geom_n = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
      let shade_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
      let atlas_dims = vec2f(textureDimensions(vsm_atlas_depth));
      let inv_atlas = vec2f(1.0) / max(atlas_dims, vec2f(1.0));

      let frame_f = f32(settings.dimensions.z & 31u);
      let p_ign = vec2f(gid.xy) + vec2f(frame_f * 5.588238, frame_f * 5.588238);
      let ang = fract(52.9829189 * fract(0.06711056 * p_ign.x + 0.00583715 * p_ign.y)) * 6.2831853;
      let rot_cs = vec2f(cos(ang), sin(ang));

      let cos_gs = clamp(dot(geom_n, shade_n), 0.0, 1.0);
      let sin_gs = sqrt(max(1.0 - cos_gs * cos_gs, 0.0));
      let max_back = min(0.12, sin_gs * 0.55);

      var p0 = 0xffffffffu;
      var p1 = 0xffffffffu;
      var p2 = 0xffffffffu;
      var p3 = 0xffffffffu;
      lit_bits = (~tile_mask) & 0xffffu;
      var smask = tile_mask;
      while (smask != 0u) {
        let li = countTrailingZeros(smask);
        smask &= ~(1u << li);
        let hdr = wg_hdr[li];
        let first_face = hdr.info.x;
        let face_count = hdr.info.y;
        let light_type = (hdr.info.w >> 8u) & 0xffu;
        let far_d = max(hdr.params.y, 0.1);
        let light_radius = max(hdr.params.z, 0.02);
        let bias_scale = max(hdr.params.w, 1.0);
        let light_pos_cull = wg_light_pos[li].xyz;
        var vis = 1.0;

        if (light_type == LOCAL_VSM_LIGHT_TYPE_RECT) {
          if (face_count > 1u) {
            var vis_sum = 0.0;
            var w_sum = 0.0;
            for (var k = 0u; k < face_count; k++) {
              let fi = first_face + k;
              let fp = get_face(fi, face_count_lds);
              let to_l = fp.light_pos_tan.xyz - world_pos;
              let d2 = dot(to_l, to_l);
              if (d2 >= far_d * far_d) {
                continue;
              }
              let l_dir = to_l * inverseSqrt(max(d2, 1e-6));
              if (dot(geom_n, l_dir) <= -0.06) {
                continue;
              }
              let v = sample_cached_face(fp, world_pos, geom_n, l_dir, light_radius, bias_scale, rot_cs, atlas_dims, inv_atlas, 4u, true);
              let w = max(dot(shade_n, l_dir), 0.05) / max(d2, 0.25);
              vis_sum += v * w;
              w_sum += w;
            }
            if (w_sum > 0.0) {
              vis = vis_sum / w_sum;
            }
          } else {
            let to_l = light_pos_cull - world_pos;
            let d2 = dot(to_l, to_l);
            if (d2 < far_d * far_d) {
              let l_dir = to_l * inverseSqrt(max(d2, 1e-6));
              let fp_cull = get_face(first_face, face_count_lds);
              vis = sample_cached_face(fp_cull, world_pos, geom_n, l_dir, light_radius, bias_scale, rot_cs, atlas_dims, inv_atlas, 4u, true);
            }
          }
        } else {
          let to_l = light_pos_cull - world_pos;
          let d2 = dot(to_l, to_l);
          if (d2 < far_d * far_d) {
            let l_dir = to_l * inverseSqrt(max(d2, 1e-8));
            let ndl_g = dot(geom_n, l_dir);
            if (ndl_g <= -max_back) {
              vis = 0.0;
            } else {
              var face_index = first_face;
              if (light_type == LOCAL_VSM_LIGHT_TYPE_POINT && face_count >= 6u) {
                face_index = first_face + local_shadow_cube_face(-to_l);
              }
              let fp = get_face(face_index, face_count_lds);
              let sampled = sample_cached_face(fp, world_pos, geom_n, l_dir, light_radius, bias_scale, rot_cs, atlas_dims, inv_atlas, 4u, false);
              let horizon = smoothstep(-max_back, max(max_back * 0.5, 0.03), ndl_g);
              vis = sampled * horizon;
            }
          }
        }

        let q = u32(round(clamp(vis, 0.0, 1.0) * 255.0));
        if (q > 0u) {
          lit_bits |= (1u << li);
        }
        let shift = (li & 3u) * 8u;
        let clear_mask = ~(0xffu << shift);
        let word_i = li >> 2u;
        if (word_i == 0u) {
          p0 = (p0 & clear_mask) | (q << shift);
        } else if (word_i == 1u) {
          p1 = (p1 & clear_mask) | (q << shift);
        } else if (word_i == 2u) {
          p2 = (p2 & clear_mask) | (q << shift);
        } else {
          p3 = (p3 & clear_mask) | (q << shift);
        }
      }

      textureStore(out_mask, half_px, vec4u(p0, p1, p2, p3));
    }
    if (lit_bits != 0u) {
      atomicOr(&wg_quad_lit[quad_idx], lit_bits);
    }
  }
  workgroupBarrier();

  if (lid < 4u) {
    let tx = group_id.x * 2u + (lid & 1u);
    let ty = group_id.y * 2u + (lid >> 1u);
    if (tx < tiles_x && ty < tiles_y) {
      let tidx = ty * tiles_x + tx;
      if (tidx < arrayLength(&out_tile_lit_mask)) {
        out_tile_lit_mask[tidx] = atomicLoad(&wg_quad_lit[lid]);
      }
    }
  }
}
`;
}

export function vsmLocalSamplingWgsl(singleTapOnly = false): string {
  return /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}

struct LocalVsmVisibility {
  visibility: f32,
  valid: bool,
}

fn local_vsm_primary_world_pixel(world_pos: vec3f, camera_pos: vec3f) -> f32 {
  return max(length(world_pos - camera_pos) * 0.001, 1e-4);
}

${LOCAL_SHADOW_CORE_HELPERS_WGSL}

fn vsm_sample_local_shadow_qualified(
  shadow_id: u32,
  light_pos: vec3f,
  world_pos: vec3f,
  geom_normal: vec3f,
  shading_normal: vec3f,
  pixel_xy: vec2f,
  single_tap: bool,
  _world_pixel: f32
) -> LocalVsmVisibility {
  let count = lighting_ranges.local_shadow_meta.y;
  if (shadow_id >= count) {
    return LocalVsmVisibility(1.0, true);
  }
  let hdr = local_shadow_read_header(shadow_id);
  let first_face = hdr.info.x;
  let face_count = hdr.info.y;
  if (face_count == 0u) {
    return LocalVsmVisibility(1.0, true);
  }
  let light_type = (hdr.info.w >> 8u) & 0xffu;
  let light_radius = max(hdr.params.z, 0.02);
  let bias_scale = max(hdr.params.w, 1.0);
  let taps = select(4u, 1u, ${singleTapOnly ? "true" : "single_tap"});
  let atlas_dims = vec2f(textureDimensions(vsm_atlas_depth));
  let inv_atlas = vec2f(1.0) / max(atlas_dims, vec2f(1.0));
  let ang = fract(52.9829189 * fract(0.06711056 * pixel_xy.x + 0.00583715 * pixel_xy.y)) * 6.2831853;
  let rot_cs = vec2f(cos(ang), sin(ang));

  if (light_type == LOCAL_VSM_LIGHT_TYPE_RECT && face_count > 1u) {
    var vis_sum = 0.0;
    var w_sum = 0.0;
    for (var k = 0u; k < face_count; k++) {
      let fi = first_face + k;
      let fp = local_shadow_face_light_pos(fi).xyz;
      let to_l = fp - world_pos;
      let d2 = max(dot(to_l, to_l), 1e-6);
      let l_dir = to_l * inverseSqrt(d2);
      if (dot(geom_normal, l_dir) <= -0.06) {
        continue;
      }
      let v = local_shadow_sample_face_core(
        fi, world_pos, geom_normal, l_dir, light_radius, bias_scale, rot_cs, atlas_dims, inv_atlas, taps, true
      );
      let w = max(dot(shading_normal, l_dir), 0.05) / max(d2, 0.25);
      vis_sum += v * w;
      w_sum += w;
    }
    if (w_sum <= 0.0) {
      return LocalVsmVisibility(1.0, true);
    }
    return LocalVsmVisibility(vis_sum / w_sum, true);
  }

  let to_light = light_pos - world_pos;
  let dist2 = max(dot(to_light, to_light), 1e-8);
  let l_dir = to_light * inverseSqrt(dist2);
  let ndl_g = dot(geom_normal, l_dir);
  let cos_gs = clamp(dot(geom_normal, shading_normal), 0.0, 1.0);
  let sin_gs = sqrt(max(1.0 - cos_gs * cos_gs, 0.0));
  let max_back = min(0.12, sin_gs * 0.55);
  if (ndl_g <= -max_back && light_type != LOCAL_VSM_LIGHT_TYPE_RECT) {
    return LocalVsmVisibility(0.0, true);
  }

  var face_index = first_face;
  if (light_type == LOCAL_VSM_LIGHT_TYPE_POINT && face_count >= 6u) {
    face_index = first_face + local_shadow_cube_face(-to_light);
  }
  let vis = local_shadow_sample_face_core(
    face_index,
    world_pos,
    geom_normal,
    l_dir,
    light_radius,
    bias_scale,
    rot_cs,
    atlas_dims,
    inv_atlas,
    taps,
    light_type == LOCAL_VSM_LIGHT_TYPE_RECT
  );
  let horizon = select(
    smoothstep(-max_back, max(max_back * 0.5, 0.03), ndl_g),
    1.0,
    light_type == LOCAL_VSM_LIGHT_TYPE_RECT
  );
  return LocalVsmVisibility(vis * horizon, true);
}

fn vsm_sample_local_shadow_mode(
  shadow_id: u32,
  light_pos: vec3f,
  world_pos: vec3f,
  geom_normal: vec3f,
  shading_normal: vec3f,
  pixel_xy: vec2f,
  single_tap: bool
) -> f32 {
  return vsm_sample_local_shadow_qualified(
    shadow_id,
    light_pos,
    world_pos,
    geom_normal,
    shading_normal,
    pixel_xy,
    single_tap,
    -1.0
  ).visibility;
}

fn vsm_sample_local_shadow(
  shadow_id: u32,
  light_pos: vec3f,
  world_pos: vec3f,
  geom_normal: vec3f,
  shading_normal: vec3f,
  pixel_xy: vec2f
) -> f32 {
  return vsm_sample_local_shadow_mode(
    shadow_id,
    light_pos,
    world_pos,
    geom_normal,
    shading_normal,
    pixel_xy,
    false
  );
}
`;
}

export const VSM_LOCAL_SAMPLING_WGSL = vsmLocalSamplingWgsl(false);
export const VSM_LOCAL_CLASSIFY_HELPERS_WGSL = "";
