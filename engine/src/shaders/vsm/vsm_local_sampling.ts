/**
 * Consumer-side Local Light VSM sampling WGSL (shared by NativeSurface, NativeTransparent,
 * and optional W2 Froxel Volumetric Fog).
 * Reads packed LocalVsmLightHeader / LocalVsmFaceProjection / 4-byte descriptors directly
 * from the unified FinalPixel `lighting_directory` storage buffer (+0 extra buffer bindings!)
 * and samples the shared `vsm_atlas_depth` (`depth32float`) with Castano-13 PCF / Jimenez-14 PCSS.
 */
import { LOCAL_VSM_ABI_WGSL } from "../../gpu/GpuLocalVsmAbi.js";

export const NATIVE_LOCAL_VSM_SAMPLER_BINDING = 31;

/**
 * Pure CPU exact mirror of Card F4 local VSM shadow terminator & geometric horizon attenuation
 * (Estevez & Chiang 2019 smooth horizon + curvature chord lift; zero effect on flat geometry where N_g == N_s).
 */
export function localVsmTerminatorTerms(
  ndlGeom: number,
  ndlShading: number,
  dotGeomShading: number
): { readonly occluded: boolean; readonly horizonVis: number; readonly termLiftScale: number; readonly blendToShading: number } {
  const cosGs = Math.min(1, Math.max(0, dotGeomShading));
  const sinGs = Math.sqrt(Math.max(1 - cosGs * cosGs, 0));
  const maxBackTol = Math.min(0.12, Math.max(0, sinGs * 0.55));
  if (ndlGeom <= -maxBackTol) {
    return { occluded: true, horizonVis: 0, termLiftScale: 0, blendToShading: 0 };
  }
  const edgeHi = Math.max(maxBackTol * 0.5, 0.03);
  let horizonVis = 1.0;
  if (ndlGeom < 0.06) {
    const t = Math.min(1, Math.max(0, (ndlGeom - -maxBackTol) / Math.max(edgeHi - -maxBackTol, 1e-6)));
    horizonVis = t * t * (3 - 2 * t);
  }
  const termGap = Math.max(ndlShading - ndlGeom, 0);
  const blendToShading = Math.min(1, Math.max(0, termGap * 2.5)) * 0.5;
  const termLiftScale = Math.min(1.25, Math.max(0, termGap * 1.6));
  return { occluded: false, horizonVis, termLiftScale, blendToShading };
}

export function vsmLocalSamplingWgsl(singleTapOnly = false): string {
  const multiTapBody = singleTapOnly
    ? `  let v = LOCAL_VSM_VOGEL_8[phase & 7u] * 1.15;
  let off = vec2f(rot_cs.x * v.x - rot_cs.y * v.y, rot_cs.y * v.x + rot_cs.x * v.y);
  return local_vsm_sample_depth_bilinear(center_texel + off, slot_min, slot_max, atlas_inv_size, ref_depth) * horizon_vis;`
    : `  if (single_tap) {
    // V2-W3 MegaLights coherent 1-tap HW 2x2 bilinear compare with IGN Vogel jitter (denoised by ReBLUR-lite).
    let v = LOCAL_VSM_VOGEL_8[phase & 7u] * 1.15;
    let off = vec2f(rot_cs.x * v.x - rot_cs.y * v.y, rot_cs.y * v.x + rot_cs.x * v.y);
    return local_vsm_sample_depth_bilinear(center_texel + off, slot_min, slot_max, atlas_inv_size, ref_depth) * horizon_vis;
  }

  var filter_radius_texels = 1.85;
  if (filter_mode == 2u) {
    // Physical PCSS blocker search within physical border safety margin (<= 3.5 texels).
    // Derivation (M3 2026-12-11 Cost Card):
    //   PCF taps LOCAL_VSM_VOGEL_8[1,3,5,7] reach max radius 0.9682 * 3.5 = 3.389 texels.
    //   Blocker taps LOCAL_VSM_VOGEL_8[0,2,4,6] reach outer radius 0.9039 * search_texels.
    //   With search_texels >= 3.5 (up to 3.75 -> outer tap 3.390 texels, clamped inside 3.5-texel border),
    //   the 4 perimeter blocker taps + 1 center texel strictly envelope the entire 3.389-texel PCF disk,
    //   allowing solid umbra pixels (blocker_count == 4 && center occluded) to early-out and skip 4 HW
    //   compare taps (~21M TMU compare fetches deleted per 1080p frame in occluded rooms).
    let revert_pcss_umbra = (local_flags & 2u) != 0u;
    let h_p = local_vsm_read_header(shadow_id).params;
    let near_p = h_p.x;
    let far_p = h_p.y;
    let light_radius = h_p.z;
    let receiver_lin = local_vsm_linearize_depth(ref_depth, near_p, far_p);
    let search_texels = select(
      clamp(max((light_radius / max(world_texel, 1e-4)) * 0.85, 3.5), 1.0, 3.75),
      clamp((light_radius / max(world_texel, 1e-4)) * 0.75, 1.0, 3.25),
      revert_pcss_umbra
    );

    var blocker_sum = 0.0;
    var blocker_count = 0.0;
    let axis_u_blk = u32(axis_f);
    for (var b = 0u; b < 4u; b++) {
      let vb = LOCAL_VSM_VOGEL_8[b * 2u] * search_texels;
      let off = vec2f(rot_cs.x * vb.x - rot_cs.y * vb.y, rot_cs.y * vb.x + rot_cs.x * vb.y);
      // Cross-page blocker lookup (LOCAL_VSM_BORDER == 0): prevents blocker taps near page seams from
      // clamping inside a lit page and returning blocker_count == 0 -> horizon_vis (floating yellow blob leak!).
      let d_map = local_vsm_load_depth_cross_page(
        sample_face_idx,
        resolved_mip,
        axis_u_blk,
        resolved_page,
        page_uv,
        off,
        origin,
        slot_min,
        slot_max
      );
      if (d_map > ref_depth) {
        blocker_sum += local_vsm_linearize_depth(d_map, near_p, far_p);
        blocker_count += 1.0;
      }
    }
    if (blocker_count < 0.5) {
      return horizon_vis;
    }
    let avg_blocker = blocker_sum / blocker_count;
    let penumbra_world = light_radius * max(receiver_lin - avg_blocker, 0.0) / max(avg_blocker, near_p);
    // Card F2: 1.25-texel Nyquist anti-aliasing floor prevents hard texel stair-stepping on small moving point lights
    // once TAA static_lock unlocks, while leaving larger physical penumbrae untouched.
    let min_pcss_texels = select(1.25, 0.75, revert_f2);
    filter_radius_texels = clamp(penumbra_world / max(world_texel, 1e-4), min_pcss_texels, 3.5);
    if (revert_pcss_umbra) {
      if (blocker_count >= 3.5 && filter_radius_texels <= search_texels * 0.85) {
        return 0.0;
      }
    } else if (blocker_count >= 3.5 && filter_radius_texels <= max(search_texels, 3.5)) {
      let d_center = textureLoad(vsm_atlas_depth, vec2i(clamp(center_texel, slot_min, slot_max)), 0);
      if (d_center > ref_depth) {
        return 0.0;
      }
    }
  }

  // Hardware 2x2 bilinear-PCF rotated Vogel taps (4 taps = 16-sample effective bilinear PCF
  // executed in dedicated TMU compare units, 2x smoother than 8-tap nearest-point textureLoad).
  var visibility = 0.0;
  let axis_u_tap = u32(axis_f);
  for (var t = 0u; t < 4u; t++) {
    let vt = LOCAL_VSM_VOGEL_8[t * 2u + select(0u, 1u, filter_mode == 2u)] * filter_radius_texels;
    let off = vec2f(rot_cs.x * vt.x - rot_cs.y * vt.y, rot_cs.y * vt.x + rot_cs.x * vt.y);
    visibility += local_vsm_sample_tap_cross_page(
      sample_face_idx,
      resolved_mip,
      axis_u_tap,
      resolved_page,
      page_uv,
      off,
      origin,
      slot_min,
      slot_max,
      atlas_inv_size,
      ref_depth
    );
  }
  return visibility * 0.25 * horizon_vis;`;
  return /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}
@group(1) @binding(${NATIVE_LOCAL_VSM_SAMPLER_BINDING}) var vsm_local_compare_sampler: sampler_comparison;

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

// Stream matrix-vector multiply from uniform/L1 lighting_directory so a 16-VGPR mat4x4f
// never stays live across the descriptor mip loop or shadow filtering.
fn local_vsm_project(face_index: u32, p: vec3f) -> vec4f {
  let base = lighting_ranges.local_shadow_meta.z + face_index * LOCAL_VSM_FACE_PROJ_WORDS;
  var r = vec4f(
    bitcast<f32>(lighting_directory[base + 12u]),
    bitcast<f32>(lighting_directory[base + 13u]),
    bitcast<f32>(lighting_directory[base + 14u]),
    bitcast<f32>(lighting_directory[base + 15u])
  );
  r += vec4f(
    bitcast<f32>(lighting_directory[base + 0u]),
    bitcast<f32>(lighting_directory[base + 1u]),
    bitcast<f32>(lighting_directory[base + 2u]),
    bitcast<f32>(lighting_directory[base + 3u])
  ) * p.x;
  r += vec4f(
    bitcast<f32>(lighting_directory[base + 4u]),
    bitcast<f32>(lighting_directory[base + 5u]),
    bitcast<f32>(lighting_directory[base + 6u]),
    bitcast<f32>(lighting_directory[base + 7u])
  ) * p.y;
  r += vec4f(
    bitcast<f32>(lighting_directory[base + 8u]),
    bitcast<f32>(lighting_directory[base + 9u]),
    bitcast<f32>(lighting_directory[base + 10u]),
    bitcast<f32>(lighting_directory[base + 11u])
  ) * p.z;
  return r;
}

fn local_vsm_focal_scale(face_index: u32) -> f32 {
  let base = lighting_ranges.local_shadow_meta.z + face_index * LOCAL_VSM_FACE_PROJ_WORDS;
  return max(
    length(vec3f(
      bitcast<f32>(lighting_directory[base + 0u]),
      bitcast<f32>(lighting_directory[base + 4u]),
      bitcast<f32>(lighting_directory[base + 8u])
    )),
    1e-4
  );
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

// Card H2 (VSM 2.0 border = 0): resolves cross-page neighbor taps on the same face cleanly
// while staying 1-tap fast inside the 64x64 slot interior.
fn local_vsm_sample_tap_cross_page(
  face_idx: u32,
  resolved_mip: u32,
  axis_u: u32,
  resolved_page: vec2u,
  page_uv: vec2f,
  offset_texels: vec2f,
  origin: vec2f,
  slot_min: vec2f,
  slot_max: vec2f,
  atlas_inv_size: vec2f,
  ref_depth: f32
) -> f32 {
  let target_local = page_uv * f32(LOCAL_VSM_PAGE_SIZE) + offset_texels;
  let border_f = f32(LOCAL_VSM_BORDER);
  let page_f = f32(LOCAL_VSM_PAGE_SIZE);
  if (all(target_local >= vec2f(-border_f + 0.5)) && all(target_local <= vec2f(page_f + border_f - 0.5))) {
    let uv = clamp(origin + target_local, slot_min, slot_max) * atlas_inv_size;
    return textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, uv, ref_depth);
  }
  let full_texel = vec2f(resolved_page) * page_f + target_local;
  let max_texel = f32(axis_u) * page_f - 0.5;
  let clamped_full = clamp(full_texel, vec2f(0.5), vec2f(max_texel));
  let nbr_page = min(vec2u(clamped_full / page_f), vec2u(axis_u - 1u));
  if (all(nbr_page == resolved_page)) {
    let uv = clamp(origin + target_local, slot_min, slot_max) * atlas_inv_size;
    return textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, uv, ref_depth);
  }
  let nd = local_vsm_read_descriptor(face_idx, resolved_mip, nbr_page);
  let ns = (nd >> 24u) & 0xfu;
  if (ns == LOCAL_VSM_DESC_EMPTY) {
    return 1.0;
  }
  if (ns == LOCAL_VSM_DESC_VALID) {
    let nsx = f32(nd & 0x3ffu);
    let nsy = f32((nd >> 10u) & 0x3ffu);
    let stride = f32(LOCAL_VSM_SLOT_STRIDE);
    let n_origin = vec2f(nsx * stride + border_f, nsy * stride + border_f);
    let n_min = vec2f(nsx * stride + 0.5, nsy * stride + 0.5);
    let n_max = vec2f((nsx + 1.0) * stride - 0.5, (nsy + 1.0) * stride - 0.5);
    let n_local = clamped_full - vec2f(nbr_page) * page_f;
    let n_uv = clamp(n_origin + n_local, n_min, n_max) * atlas_inv_size;
    return textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, n_uv, ref_depth);
  }
  let uv = clamp(origin + target_local, slot_min, slot_max) * atlas_inv_size;
  return textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, uv, ref_depth);
}

fn local_vsm_load_depth_cross_page(
  face_idx: u32,
  resolved_mip: u32,
  axis_u: u32,
  resolved_page: vec2u,
  page_uv: vec2f,
  offset_texels: vec2f,
  origin: vec2f,
  slot_min: vec2f,
  slot_max: vec2f
) -> f32 {
  let target_local = page_uv * f32(LOCAL_VSM_PAGE_SIZE) + offset_texels;
  let border_f = f32(LOCAL_VSM_BORDER);
  let page_f = f32(LOCAL_VSM_PAGE_SIZE);
  if (all(target_local >= vec2f(-border_f + 0.5)) && all(target_local <= vec2f(page_f + border_f - 0.5))) {
    return textureLoad(vsm_atlas_depth, vec2i(clamp(origin + target_local, slot_min, slot_max)), 0);
  }
  let full_texel = vec2f(resolved_page) * page_f + target_local;
  let max_texel = f32(axis_u) * page_f - 0.5;
  let clamped_full = clamp(full_texel, vec2f(0.5), vec2f(max_texel));
  let nbr_page = min(vec2u(clamped_full / page_f), vec2u(axis_u - 1u));
  if (all(nbr_page == resolved_page)) {
    return textureLoad(vsm_atlas_depth, vec2i(clamp(origin + target_local, slot_min, slot_max)), 0);
  }
  let nd = local_vsm_read_descriptor(face_idx, resolved_mip, nbr_page);
  let ns = (nd >> 24u) & 0xfu;
  if (ns == LOCAL_VSM_DESC_EMPTY) {
    return 0.0;
  }
  if (ns == LOCAL_VSM_DESC_VALID) {
    let nsx = f32(nd & 0x3ffu);
    let nsy = f32((nd >> 10u) & 0x3ffu);
    let stride = f32(LOCAL_VSM_SLOT_STRIDE);
    let n_origin = vec2f(nsx * stride + border_f, nsy * stride + border_f);
    let n_min = vec2f(nsx * stride + 0.5, nsy * stride + 0.5);
    let n_max = vec2f((nsx + 1.0) * stride - 0.5, (nsy + 1.0) * stride - 0.5);
    let n_local = clamped_full - vec2f(nbr_page) * page_f;
    return textureLoad(vsm_atlas_depth, vec2i(clamp(n_origin + n_local, n_min, n_max)), 0);
  }
  return textureLoad(vsm_atlas_depth, vec2i(clamp(origin + target_local, slot_min, slot_max)), 0);
}

fn local_vsm_sample_depth_bilinear(
  atlas_texel: vec2f,
  slot_min: vec2f,
  slot_max: vec2f,
  atlas_inv_size: vec2f,
  ref_depth: f32
) -> f32 {
  // Hardware 2x2 bilinear depth comparison (Reverse-Z greater-equal: lit when ref_depth >= map_depth).
  let uv = clamp(atlas_texel, slot_min, slot_max) * atlas_inv_size;
  return textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, uv, ref_depth);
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

fn vsm_sample_local_shadow_mode(
  shadow_id: u32,
  light_pos: vec3f,
  world_pos: vec3f,
  geom_normal: vec3f,
  shading_normal: vec3f,
  pixel_xy: vec2f,
  single_tap: bool
) -> f32 {
  let light_count = lighting_ranges.local_shadow_meta.y;
  let face_total = lighting_ranges.local_shadow_meta.w;
  if (shadow_id >= light_count || face_total == 0u) {
    return 1.0;
  }

  let to_receiver = world_pos - light_pos;
  let dist = length(to_receiver);
  if (dist <= 1e-4) {
    return 1.0;
  }
  let l_dir = -to_receiver / dist;
  let local_flags = (lighting_ranges.local_shadow_desc.w >> 16u) & 0xffffu;
  let revert_normal_bias = (local_flags & 1u) != 0u;
  let revert_f2 = (local_flags & 4u) != 0u;
  let revert_terminator = (local_flags & 8u) != 0u;

  let ndl_g = dot(geom_normal, l_dir);
  var horizon_vis = 1.0;
  if (revert_terminator) {
    if (ndl_g <= 0.005) {
      return 1.0;
    }
  } else if (ndl_g < 0.06) {
    // Card F4: geometric horizon & curvature terminator guard (Estevez & Chiang 2019).
    // Fast-path skips cos_gs/sqrt/smoothstep on ~96% of lit pixels (ndl_g >= 0.06 guarantees
    // ndl_g > -max_back_tol and horizon_vis == 1.0 bit-identically).
    let cos_gs = clamp(dot(geom_normal, shading_normal), 0.0, 1.0);
    let sin_gs = sqrt(max(1.0 - cos_gs * cos_gs, 0.0));
    let max_back_tol = clamp(sin_gs * 0.55, 0.0, 0.12);
    if (ndl_g <= -max_back_tol) {
      return 0.0;
    }
    horizon_vis = smoothstep(-max_back_tol, max(max_back_tol * 0.5, 0.03), ndl_g);
  }

  let h0 = local_vsm_read_header(shadow_id);
  let first_face = h0.info.x;
  let face_count = h0.info.y;
  let filter_mode = h0.info.z;
  let bias_scale = h0.params.w;
  if (face_count == 0u || first_face >= face_total || dist >= h0.params.y) {
    return horizon_vis;
  }

  let face_offset = select(0u, local_vsm_select_cube_face(to_receiver), face_count == 6u);
  let face_idx = first_face + face_offset;
  if (face_idx >= face_total) {
    return horizon_vis;
  }

  // Project un-biased position to pick the finest resident mip (0..4) with smooth coarse fallback.
  let base_clip = local_vsm_project(face_idx, world_pos);
  if (base_clip.w <= 1e-4) {
    return horizon_vis;
  }
  let base_ndc = base_clip.xyz / base_clip.w;
  if (abs(base_ndc.x) > 1.0 || abs(base_ndc.y) > 1.0 || base_ndc.z <= 0.0 || base_ndc.z >= 1.0) {
    return horizon_vis;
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
      return horizon_vis;
    }
  }
  if (resolved_desc == 0u) {
    return horizon_vis;
  }

  // Adaptive world-space Normal Offset Bias proportional to the resolved virtual texel size.
  // Derivation (M3 Q9 2026-12-11, Holbert GDC 2011 Normal Offset Law):
  //   Displacing world_pos by delta_n along world_normal before projecting into light clip space
  //   already provides delta_z_ray = delta_n / cos(theta) depth clearance relative to the tangent
  //   receiver plane (n . dx = 0). Requiring delta_n / cos(theta) >= R_tap * world_texel * tan(theta)
  //   cancels 1 / cos(theta) on both sides, yielding delta_n ~ world_texel * sin(theta) (slope_scale).
  let focal_scale = local_vsm_focal_scale(face_idx);
  var axis_f = f32(local_vsm_mip_axis(resolved_mip));
  let face_texels = axis_f * f32(LOCAL_VSM_PAGE_SIZE);
  var world_texel = (2.0 * base_clip.w / focal_scale) / face_texels;
  let ndl = clamp(ndl_g, 0.0, 1.0);
  let slope_scale = sqrt(max(1.0 - ndl * ndl, 0.0));
  let slope_tan = clamp(slope_scale / max(ndl, 0.22), 0.0, 3.2);
  var bias_normal = geom_normal;
  var term_lift_scale = 0.0;
  if (!revert_terminator) {
    let ndl_s = dot(shading_normal, l_dir);
    let term_gap = max(ndl_s - ndl_g, 0.0);
    if (term_gap > 1e-4) {
      let bn_raw = mix(geom_normal, shading_normal, saturate(term_gap * 2.5) * 0.5);
      let bn_len2 = dot(bn_raw, bn_raw);
      bias_normal = select(geom_normal, bn_raw * inverseSqrt(bn_len2), bn_len2 > 1e-6);
      term_lift_scale = clamp(term_gap * 1.6, 0.0, 1.25);
    }
  }
  let bias_world = select(
    world_texel * bias_scale * (0.35 + 0.85 * slope_scale + term_lift_scale),
    world_texel * bias_scale * (0.6 + 0.95 * slope_tan),
    revert_normal_bias
  );
  let ray_bias = select(world_texel * 0.35, world_texel * 0.5, revert_normal_bias);
  let biased_world = world_pos + bias_normal * bias_world + l_dir * ray_bias;

  // Card F3: re-select cubemap face, re-project biased_world, and re-resolve virtual page descriptor
  // whenever normal/ray bias pushes the sample point across a 90-degree face seam or virtual page edge.
  // Only test face seam crossing when |base_ndc| > 0.90 (impossible to cross 90° face edge from interior);
  // loop-free 2-probe lookup (resolved_mip -> coarse mip 3) + shared focal_scale preserves Turing occupancy.
  var sample_face_idx = face_idx;
  if (!revert_f2 && face_count == 6u && max(abs(base_ndc.x), abs(base_ndc.y)) > 0.90) {
    let biased_face_offset = local_vsm_select_cube_face(biased_world - light_pos);
    let cand_face = first_face + biased_face_offset;
    if (cand_face < face_total) {
      sample_face_idx = cand_face;
    }
  }
  let clip = local_vsm_project(sample_face_idx, biased_world);
  if (clip.w <= 1e-4) {
    return horizon_vis;
  }
  let ndc = clip.xyz / clip.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let ref_depth = clamp(ndc.z + 1.5e-5, 0.0, 1.0);

  if (!revert_f2) {
    let uv_clamped = clamp(uv, vec2f(0.0), vec2f(0.999999));
    let axis_u = u32(axis_f);
    let biased_page = min(vec2u(uv_clamped * axis_f), vec2u(axis_u - 1u));
    if (sample_face_idx != face_idx || any(biased_page != resolved_page)) {
      var re_desc = 0u;
      var re_mip = resolved_mip;
      var re_page = biased_page;
      let d0 = local_vsm_read_descriptor(sample_face_idx, resolved_mip, biased_page);
      let s0 = (d0 >> 24u) & 0xfu;
      if (s0 == LOCAL_VSM_DESC_VALID) {
        re_desc = d0;
      } else if (s0 == LOCAL_VSM_DESC_EMPTY) {
        return horizon_vis;
      } else if (resolved_mip < LOCAL_VSM_MIP_COUNT - 1u) {
        // Walk progressively coarser mips (resolved_mip+1 .. mip 4) instead of jumping straight to mip 4
        // (prevents 11 cm mip-4 texel bias from leaking orbiting point light past thin doorframes/boxes).
        for (var cm = resolved_mip + 1u; cm < LOCAL_VSM_MIP_COUNT; cm++) {
          let axc = local_vsm_mip_axis(cm);
          let cpage = min(vec2u(uv_clamped * f32(axc)), vec2u(axc - 1u));
          let dc = local_vsm_read_descriptor(sample_face_idx, cm, cpage);
          let sc = (dc >> 24u) & 0xfu;
          if (sc == LOCAL_VSM_DESC_VALID) {
            re_desc = dc;
            re_mip = cm;
            re_page = cpage;
            break;
          } else if (sc == LOCAL_VSM_DESC_EMPTY) {
            return horizon_vis;
          }
        }
      }
      if (re_desc != 0u) {
        resolved_desc = re_desc;
        resolved_mip = re_mip;
        resolved_page = re_page;
        axis_f = f32(local_vsm_mip_axis(re_mip));
        world_texel = (2.0 * clip.w / focal_scale) / (axis_f * f32(LOCAL_VSM_PAGE_SIZE));
      } else if (sample_face_idx != face_idx) {
        return horizon_vis;
      }
    }
  }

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
  let atlas_inv_size = vec2f(1.0) / max(vec2f(textureDimensions(vsm_atlas_depth)), vec2f(1.0));

  if (filter_mode == 0u) {
    return local_vsm_sample_depth_bilinear(center_texel, slot_min, slot_max, atlas_inv_size, ref_depth) * horizon_vis;
  }

  let phase = (lighting_ranges.local_shadow_desc.w >> 8u) & 0xffu;
  let angle = local_vsm_ign(pixel_xy, phase) * 6.2831853;
  let rot_cs = vec2f(cos(angle), sin(angle));

${multiTapBody}
}

fn vsm_sample_local_shadow(
  shadow_id: u32,
  light_pos: vec3f,
  world_pos: vec3f,
  geom_normal: vec3f,
  shading_normal: vec3f,
  pixel_xy: vec2f
) -> f32 {
  return vsm_sample_local_shadow_mode(shadow_id, light_pos, world_pos, geom_normal, shading_normal, pixel_xy, false);
}
`;
}

export const VSM_LOCAL_SAMPLING_WGSL = vsmLocalSamplingWgsl(false);
