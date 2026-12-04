/**
 * Consumer-side Local Light VSM sampling WGSL (shared by NativeSurface, NativeTransparent,
 * and optional W2 Froxel Volumetric Fog).
 * Reads packed LocalVsmLightHeader / LocalVsmFaceProjection / 4-byte descriptors directly
 * from the unified FinalPixel `lighting_directory` storage buffer (+0 extra buffer bindings!)
 * and samples the shared `vsm_atlas_depth` (`depth32float`) with Castano-13 PCF / Jimenez-14 PCSS.
 */
import { LOCAL_VSM_ABI_WGSL } from "../../gpu/GpuLocalVsmAbi.js";

export const VSM_LOCAL_SAMPLING_WGSL = /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}

fn local_vsm_read_header(light_index: u32) -> LocalVsmLightHeader {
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

fn local_vsm_read_face_proj(face_index: u32) -> LocalVsmFaceProjection {
  let base = lighting_ranges.local_shadow_meta.z + face_index * LOCAL_VSM_FACE_PROJ_WORDS;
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
  let pos_range = vec4f(
    bitcast<f32>(lighting_directory[base + 16u]),
    bitcast<f32>(lighting_directory[base + 17u]),
    bitcast<f32>(lighting_directory[base + 18u]),
    bitcast<f32>(lighting_directory[base + 19u])
  );
  let info = vec4u(
    lighting_directory[base + 20u],
    lighting_directory[base + 21u],
    lighting_directory[base + 22u],
    lighting_directory[base + 23u]
  );
  return LocalVsmFaceProjection(mat4x4f(c0, c1, c2, c3), pos_range, info);
}

fn local_vsm_read_descriptor(face: u32, mip: u32, page_xy: vec2u) -> u32 {
  let entry = local_vsm_entry_index(face, mip, page_xy);
  if (entry >= lighting_ranges.local_shadow_desc.y) {
    return 0u;
  }
  return lighting_directory[lighting_ranges.local_shadow_desc.x + entry];
}

fn local_vsm_ign(pixel: vec2f, phase: u32) -> f32 {
  let jitter = pixel + vec2f(f32(phase) * 5.588238, f32(phase) * 3.178392);
  return fract(52.9829189 * fract(dot(jitter, vec2f(0.06711056, 0.00583715))));
}

fn local_vsm_sample_depth_bilinear(
  atlas_texel: vec2f,
  slot_min: vec2f,
  slot_max: vec2f,
  ref_depth: f32
) -> f32 {
  let clamped = clamp(atlas_texel, slot_min, slot_max);
  let base_f = floor(clamped - vec2f(0.5));
  let frac = clamp(clamped - vec2f(0.5) - base_f, vec2f(0.0), vec2f(1.0));
  let i0 = vec2i(base_f);
  let lo = vec2i(slot_min);
  let hi = vec2i(slot_max);
  let c00 = clamp(i0, lo, hi);
  let c10 = clamp(i0 + vec2i(1, 0), lo, hi);
  let c01 = clamp(i0 + vec2i(0, 1), lo, hi);
  let c11 = clamp(i0 + vec2i(1, 1), lo, hi);
  // Reverse-Z: lit when receiver depth >= shadow map depth (closer to light = larger z).
  let s00 = select(0.0, 1.0, ref_depth >= textureLoad(vsm_atlas_depth, c00, 0));
  let s10 = select(0.0, 1.0, ref_depth >= textureLoad(vsm_atlas_depth, c10, 0));
  let s01 = select(0.0, 1.0, ref_depth >= textureLoad(vsm_atlas_depth, c01, 0));
  let s11 = select(0.0, 1.0, ref_depth >= textureLoad(vsm_atlas_depth, c11, 0));
  return mix(mix(s00, s10, frac.x), mix(s01, s11, frac.x), frac.y);
}

fn local_vsm_linearize_depth(rz_depth: f32, near_plane: f32, far_plane: f32) -> f32 {
  let denom = near_plane + rz_depth * (far_plane - near_plane);
  return (near_plane * far_plane) / max(denom, 1e-6);
}

// 8-tap golden-angle Vogel disk offsets for fast IGN-rotated stochastic PCF / PCSS (resolved cleanly by TAA / FSR3).
const LOCAL_VSM_VOGEL_8: array<vec2f, 8> = array<vec2f, 8>(
  vec2f( 0.250000,  0.000000),
  vec2f(-0.319874,  0.292371),
  vec2f( 0.048477, -0.556934),
  vec2f( 0.422098,  0.506784),
  vec2f(-0.742921, -0.102344),
  vec2f( 0.676302, -0.479679),
  vec2f(-0.249628,  0.869191),
  vec2f(-0.414397, -0.875185)
);

fn vsm_sample_local_shadow(
  shadow_id: u32,
  world_pos: vec3f,
  world_normal: vec3f,
  pixel_xy: vec2f
) -> f32 {
  let light_count = lighting_ranges.local_shadow_meta.y;
  let face_total = lighting_ranges.local_shadow_meta.w;
  if (shadow_id >= light_count || face_total == 0u) {
    return 1.0;
  }
  let header = local_vsm_read_header(shadow_id);
  let first_face = header.info.x;
  let face_count = header.info.y;
  if (face_count == 0u || first_face >= face_total) {
    return 1.0;
  }

  let first_proj = local_vsm_read_face_proj(first_face);
  let light_pos = first_proj.light_pos_and_range.xyz;
  let to_receiver = world_pos - light_pos;
  let dist = length(to_receiver);
  if (dist <= 1e-4 || dist >= header.params.y) {
    return 1.0;
  }
  // Early-out backfacing surfaces BEFORE reading cubemap face matrix or scanning 5 mip descriptors.
  let l_dir = -to_receiver / dist;
  let ndl = dot(world_normal, l_dir);
  if (ndl <= 0.005) {
    return 1.0;
  }

  let face_offset = select(0u, local_vsm_select_cube_face(to_receiver), face_count == 6u);
  let face_idx = first_face + face_offset;
  if (face_idx >= face_total) {
    return 1.0;
  }
  var proj = first_proj;
  if (face_offset != 0u) {
    proj = local_vsm_read_face_proj(face_idx);
  }

  // Project un-biased position to pick the finest resident mip (0..4) with smooth coarse fallback.
  let base_clip = proj.light_view_proj * vec4f(world_pos, 1.0);
  if (base_clip.w <= 1e-4) {
    return 1.0;
  }
  let base_ndc = base_clip.xyz / base_clip.w;
  if (abs(base_ndc.x) > 1.0 || abs(base_ndc.y) > 1.0 || base_ndc.z <= 0.0 || base_ndc.z >= 1.0) {
    return 1.0;
  }
  let base_uv = vec2f(base_ndc.x * 0.5 + 0.5, 0.5 - base_ndc.y * 0.5);

  var resolved_desc = 0u;
  var resolved_mip = 0u;
  var resolved_page = vec2u(0u);
  for (var m = 0u; m < LOCAL_VSM_MIP_COUNT; m++) {
    let axis = local_vsm_mip_axis(m);
    let page_xy = min(vec2u(base_uv * f32(axis)), vec2u(axis - 1u));
    let d = local_vsm_read_descriptor(face_idx, m, page_xy);
    let status = (d >> 24u) & 0xfu;
    if (status == LOCAL_VSM_DESC_VALID) {
      resolved_desc = d;
      resolved_mip = m;
      resolved_page = page_xy;
      break;
    }
    if (status == LOCAL_VSM_DESC_EMPTY) {
      return 1.0;
    }
  }
  if (resolved_desc == 0u) {
    return 1.0;
  }

  // Adaptive world-space Normal Offset Bias proportional to the resolved virtual texel size.
  let focal_scale = max(
    length(vec3f(proj.light_view_proj[0].x, proj.light_view_proj[1].x, proj.light_view_proj[2].x)),
    1e-4
  );
  let axis_f = f32(local_vsm_mip_axis(resolved_mip));
  let face_texels = axis_f * f32(LOCAL_VSM_PAGE_SIZE);
  let world_texel = (2.0 * base_clip.w / focal_scale) / face_texels;
  let slope_scale = sqrt(max(1.0 - ndl * ndl, 0.0));
  let slope_tan = clamp(slope_scale / max(ndl, 0.22), 0.0, 3.2);
  let bias_world = world_texel * header.params.w * (0.6 + 0.95 * slope_tan);
  let biased_world = world_pos + world_normal * bias_world + l_dir * (world_texel * 0.5);

  let clip = proj.light_view_proj * vec4f(biased_world, 1.0);
  if (clip.w <= 1e-4) {
    return 1.0;
  }
  let ndc = clip.xyz / clip.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let ref_depth = clamp(ndc.z + 1.5e-5, 0.0, 1.0);

  let slot_x = f32(resolved_desc & 0x3ffu);
  let slot_y = f32((resolved_desc >> 10u) & 0x3ffu);
  let stride = f32(LOCAL_VSM_SLOT_STRIDE);
  let border = f32(LOCAL_VSM_BORDER);
  let page_size = f32(LOCAL_VSM_PAGE_SIZE);

  let page_uv = uv * axis_f - vec2f(resolved_page);
  let origin = vec2f(slot_x * stride + border, slot_y * stride + border);
  let center_texel = origin + page_uv * page_size;
  let slot_min = vec2f(slot_x * stride + 0.5, slot_y * stride + 0.5);
  let slot_max = vec2f((slot_x + 1.0) * stride - 0.5, (slot_y + 1.0) * stride - 0.5);

  let filter_mode = header.info.z;
  if (filter_mode == 0u) {
    return local_vsm_sample_depth_bilinear(center_texel, slot_min, slot_max, ref_depth);
  }

  let phase = (lighting_ranges.local_shadow_desc.w >> 8u) & 0xffu;
  let angle = local_vsm_ign(pixel_xy, phase) * 6.2831853;
  let rot = mat2x2f(cos(angle), -sin(angle), sin(angle), cos(angle));

  var filter_radius_texels = 1.85;
  if (filter_mode == 2u) {
    // Physical PCSS blocker search within physical border safety margin (<= 3.5 texels).
    let near_p = header.params.x;
    let far_p = header.params.y;
    let light_radius = header.params.z;
    let receiver_lin = local_vsm_linearize_depth(ref_depth, near_p, far_p);
    let search_texels = clamp((light_radius / max(world_texel, 1e-4)) * 0.75, 1.0, 3.25);

    var blocker_sum = 0.0;
    var blocker_count = 0.0;
    for (var b = 0u; b < 6u; b++) {
      let off = rot * LOCAL_VSM_VOGEL_8[b] * search_texels;
      let sample_c = vec2i(clamp(center_texel + off, slot_min, slot_max));
      let d_map = textureLoad(vsm_atlas_depth, sample_c, 0);
      if (d_map > ref_depth) {
        blocker_sum += local_vsm_linearize_depth(d_map, near_p, far_p);
        blocker_count += 1.0;
      }
    }
    if (blocker_count < 0.5) {
      return 1.0;
    }
    let avg_blocker = blocker_sum / blocker_count;
    let penumbra_world = light_radius * max(receiver_lin - avg_blocker, 0.0) / max(avg_blocker, near_p);
    filter_radius_texels = clamp(penumbra_world / max(world_texel, 1e-4), 0.75, 3.5);
  }

  // Stochastic single-texel rotated Vogel PCF (4 taps in stable-pcf, 8 taps in soft-pcss; resolved cleanly by TAA / FSR3).
  var visibility = 0.0;
  let lo_i = vec2i(slot_min);
  let hi_i = vec2i(slot_max);
  if (filter_mode == 1u) {
    for (var t = 0u; t < 4u; t++) {
      let off = rot * LOCAL_VSM_VOGEL_8[t * 2u] * filter_radius_texels;
      let sample_c = clamp(vec2i(floor(center_texel + off)), lo_i, hi_i);
      visibility += select(0.0, 1.0, ref_depth >= textureLoad(vsm_atlas_depth, sample_c, 0));
    }
    return visibility * 0.25;
  }
  for (var t = 0u; t < 8u; t++) {
    let off = rot * LOCAL_VSM_VOGEL_8[t] * filter_radius_texels;
    let sample_c = clamp(vec2i(floor(center_texel + off)), lo_i, hi_i);
    visibility += select(0.0, 1.0, ref_depth >= textureLoad(vsm_atlas_depth, sample_c, 0));
  }
  return visibility * (1.0 / 8.0);
}
`;
