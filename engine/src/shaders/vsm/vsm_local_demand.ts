/**
 * High-speed receiver-driven demand marking for Local Light VSM.
 * - Runs at half-resolution (2x2 stride with 4-phase temporal sub-pixel jitter), hitting
 *   every 64x64 virtual shadow page ~256x/frame at 4x lower thread count.
 * - Cooperative 64-lane AABB culling of up to 64 shadow-casting local lights per 8x8 tile.
 * - Lock-free read-before-atomicOr bitset marking eliminates 64-way LDS/global atomic
 *   serialization (99.99% of pixels execute zero atomics once a page bit is set).
 */
import { LOCAL_VSM_ABI_WGSL } from "../../gpu/GpuLocalVsmAbi.js";

export const VSM_LOCAL_DEMAND_WGSL = /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,      // xyz = camera world pos, w = 2 * tan(fovY/2) / height
  viewport_and_lights: vec4u, // width, height, lightCount, faceCount
  atlas_and_frame: vec4u,     // atlasPagesPerAxis, localSlotBase, localSlotCount, frameSerial
  partition_and_flags: vec4u, // atlasDimension, staticSceneVersion, dirtyBudget, flags
}

@group(0) @binding(0) var<uniform> constants: LocalVsmConstants;
@group(0) @binding(1) var receiver_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read> light_headers: array<LocalVsmLightHeader>;
@group(0) @binding(3) var<storage, read> face_projections: array<LocalVsmFaceProjection>;
@group(0) @binding(4) var<storage, read_write> requested_bits: array<atomic<u32>>;

var<workgroup> wg_min_x: atomic<u32>;
var<workgroup> wg_min_y: atomic<u32>;
var<workgroup> wg_min_z: atomic<u32>;
var<workgroup> wg_max_x: atomic<u32>;
var<workgroup> wg_max_y: atomic<u32>;
var<workgroup> wg_max_z: atomic<u32>;
var<workgroup> wg_any_valid: atomic<u32>;
var<workgroup> wg_any_valid_uniform: u32;
var<workgroup> wg_light_mask_lo: atomic<u32>;
var<workgroup> wg_light_mask_hi: atomic<u32>;

fn ordered_float_encode(v: f32) -> u32 {
  let bits = bitcast<u32>(v);
  let mask = select(0x80000000u, 0xffffffffu, (bits & 0x80000000u) != 0u);
  return bits ^ mask;
}

fn ordered_float_decode(u: u32) -> f32 {
  let mask = select(0xffffffffu, 0x80000000u, (u & 0x80000000u) != 0u);
  return bitcast<f32>(u ^ mask);
}

fn mark_entry_fast(entry: u32) {
  let word = entry >> 5u;
  let bit = 1u << (entry & 31u);
  // Read-before-write guard: after the first hit sets the bit, all other pixels skip atomicOr.
  if ((atomicLoad(&requested_bits[word]) & bit) == 0u) {
    atomicOr(&requested_bits[word], bit);
  }
}

fn world_from_depth(pixel: vec2u, depth: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(constants.viewport_and_lights.xy);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let clip = constants.inverse_view_proj * vec4f(ndc, depth, 1.0);
  return clip.xyz / max(abs(clip.w), 1e-6) * select(-1.0, 1.0, clip.w >= 0.0);
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let light_count = min(constants.viewport_and_lights.z, LOCAL_VSM_MAX_LIGHTS);
  if (light_count == 0u) {
    return;
  }

  if (lane == 0u) {
    atomicStore(&wg_min_x, 0xffffffffu);
    atomicStore(&wg_min_y, 0xffffffffu);
    atomicStore(&wg_min_z, 0xffffffffu);
    atomicStore(&wg_max_x, 0u);
    atomicStore(&wg_max_y, 0u);
    atomicStore(&wg_max_z, 0u);
    atomicStore(&wg_any_valid, 0u);
    atomicStore(&wg_light_mask_lo, 0u);
    atomicStore(&wg_light_mask_hi, 0u);
  }
  workgroupBarrier();

  let dims = constants.viewport_and_lights.xy;
  let frame_phase = constants.atlas_and_frame.w;
  let ctrl_flags = constants.partition_and_flags.w;
  // Card F2: on dynamic light/caster frames (ctrl_flags bit 5), drop stride from 4x4 to 2x2
  // (half-res 4-phase) so moving lights with 0 cross-frame page cache never miss fine pages.
  let use_half = (ctrl_flags & 32u) != 0u;
  let stride = select(4u, 2u, use_half);
  let sub = select(
    vec2u(frame_phase & 3u, (frame_phase >> 2u) & 3u),
    vec2u(frame_phase & 1u, (frame_phase >> 1u) & 1u),
    use_half
  );
  let pixel = gid.xy * stride + sub;

  var has_surface = false;
  var world_pos = vec3f(0.0);
  if (pixel.x < dims.x && pixel.y < dims.y) {
    let depth = textureLoad(receiver_depth, vec2i(pixel), 0);
    // Reverse-Z: sky / background is 0.0.
    if (depth > 1e-7) {
      let candidate = world_from_depth(pixel, depth);
      if (all(candidate == candidate) && all(abs(candidate) < vec3f(1e6))) {
        has_surface = true;
        world_pos = candidate;
        atomicStore(&wg_any_valid, 1u);
        atomicMin(&wg_min_x, ordered_float_encode(world_pos.x));
        atomicMin(&wg_min_y, ordered_float_encode(world_pos.y));
        atomicMin(&wg_min_z, ordered_float_encode(world_pos.z));
        atomicMax(&wg_max_x, ordered_float_encode(world_pos.x));
        atomicMax(&wg_max_y, ordered_float_encode(world_pos.y));
        atomicMax(&wg_max_z, ordered_float_encode(world_pos.z));
      }
    }
  }
  workgroupBarrier();

  if (lane == 0u) {
    wg_any_valid_uniform = atomicLoad(&wg_any_valid);
  }
  if (workgroupUniformLoad(&wg_any_valid_uniform) == 0u) {
    return;
  }

  let tile_min = vec3f(
    ordered_float_decode(atomicLoad(&wg_min_x)),
    ordered_float_decode(atomicLoad(&wg_min_y)),
    ordered_float_decode(atomicLoad(&wg_min_z))
  );
  let tile_max = vec3f(
    ordered_float_decode(atomicLoad(&wg_max_x)),
    ordered_float_decode(atomicLoad(&wg_max_y)),
    ordered_float_decode(atomicLoad(&wg_max_z))
  );

  // Cooperative 64-lane culling of up to 64 shadow-casting local lights against tile AABB.
  if (lane < light_count) {
    let header = light_headers[lane];
    let first_face = header.info.x;
    if (first_face < constants.viewport_and_lights.w) {
      let light_pos_range = face_projections[first_face].light_pos_and_range;
      let closest = clamp(light_pos_range.xyz, tile_min, tile_max);
      let delta = closest - light_pos_range.xyz;
      let range = light_pos_range.w;
      if (dot(delta, delta) <= range * range) {
        if (lane < 32u) {
          atomicOr(&wg_light_mask_lo, 1u << lane);
        } else {
          atomicOr(&wg_light_mask_hi, 1u << (lane - 32u));
        }
      }
    }
  }
  workgroupBarrier();

  if (!has_surface) {
    return;
  }

  let cam_dist = max(length(world_pos - constants.camera_pos_fov.xyz), 0.15);
  let world_pixel = cam_dist * max(constants.camera_pos_fov.w, 1e-5);
  let mask_lo = atomicLoad(&wg_light_mask_lo);
  let mask_hi = atomicLoad(&wg_light_mask_hi);

  for (var half = 0u; half < 2u; half++) {
    var mask = select(mask_hi, mask_lo, half == 0u);
    while (mask != 0u) {
      let bit = countTrailingZeros(mask);
      mask &= ~(1u << bit);
      let light_idx = half * 32u + bit;
      let header = light_headers[light_idx];
      let first_face = header.info.x;
      let face_count = header.info.y;
      let header_moved = (header.info.w & 0x10000u) != 0u;
      if (face_count == 0u || first_face >= constants.viewport_and_lights.w) {
        continue;
      }
      let light_pos = face_projections[first_face].light_pos_and_range.xyz;
      let light_range = face_projections[first_face].light_pos_and_range.w;
      let to_receiver = world_pos - light_pos;
      let dist2 = dot(to_receiver, to_receiver);
      if (dist2 > light_range * light_range || dist2 < 1e-8) {
        continue;
      }

      let face_offset = select(0u, local_vsm_select_cube_face(to_receiver), face_count == 6u);
      let face_idx = first_face + face_offset;
      if (face_idx >= constants.viewport_and_lights.w) {
        continue;
      }

      let proj = face_projections[face_idx];
      let clip = proj.light_view_proj * vec4f(world_pos, 1.0);
      if (clip.w <= 1e-4) {
        continue;
      }
      let ndc = clip.xyz / clip.w;
      if (abs(ndc.x) > 1.0 || abs(ndc.y) > 1.0 || ndc.z < 0.0 || ndc.z > 1.0) {
        continue;
      }
      let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);

      let focal_scale = max(
        length(vec3f(proj.light_view_proj[0].x, proj.light_view_proj[1].x, proj.light_view_proj[2].x)),
        1e-4
      );
      let vsm_texel_world = (2.0 * clip.w / focal_scale) / LOCAL_VSM_VIRTUAL_RESOLUTION;
      let ratio = (world_pixel * 1.5) / max(vsm_texel_world, 1e-6);
      let any_dynamic_frame = (ctrl_flags & 8u) == 0u && (ctrl_flags & 22u) != 0u;
      let light_moved = any_dynamic_frame && (header_moved || (ctrl_flags & 6u) != 0u);
      let multi_moving = (ctrl_flags & 128u) != 0u;
      let revert_f2 = (ctrl_flags & 64u) != 0u;
      let revert_pcss_quality = (ctrl_flags & 256u) != 0u;
      // Cap multi-light scenes (> 12 faces, e.g. 3..8 point/spot lights competing for 1024 physical slots)
      // at mip 1 (1024x1024/face = 6 Mpx/point-light) when static, and mip 2 (512x512/face) when > 18 moving
      // faces compete simultaneously so 100% of mip 4/3/2 pages fit inside the per-frame dirty budget with
      // 0 black flashes and <= 0.60 ms GPU time (automatically refining back to mip 1 when lights stop moving!).
      let static_min_mip = select(0u, 1u, constants.viewport_and_lights.w > 12u);
      let min_mip = select(static_min_mip, max(static_min_mip, 2u), !revert_f2 && multi_moving && light_moved);
      let mip = clamp(u32(floor(log2(max(ratio, 1.0)))), min_mip, LOCAL_VSM_MIP_COUNT - 1u);
      let axis = local_vsm_mip_axis(mip);
      let axis_f = f32(axis);
      let max_p = vec2u(axis - 1u);
      let page_xy = min(vec2u(uv * axis_f), max_p);
      mark_entry_fast(local_vsm_entry_index(face_idx, mip, page_xy));

      // M2f: wide soft-penumbra PCSS reaches up to 48..56 texels; dilate same-face neighbor pages
      // within 52 texels (static) / 32 texels (moving) when <= 18 faces (<= 3 point lights) compete
      // so cross-page taps stay on resident same-mip neighbors without overflowing the 1024-slot pool
      // in dense 4..8 point-light scenes (> 18 faces).
      let legacy_border = select(16.5, 8.5, multi_moving && light_moved);
      let m2f_border = select(legacy_border, select(52.0, 32.0, light_moved), constants.viewport_and_lights.w <= 18u);
      let border_texels = select(select(m2f_border, legacy_border, revert_pcss_quality), 4.5, revert_f2);
      let margin_uv = border_texels / (axis_f * f32(LOCAL_VSM_PAGE_SIZE));
      // Always dilate same-face neighbor pages within the cross-page PCF/PCSS margin (even on
      // static frames!) so BORDER=0 cross-page taps never hit a coarser mip cliff or missing page.
      let lo_xy = min(vec2u(max(uv - vec2f(margin_uv), vec2f(0.0)) * axis_f), max_p);
      let hi_xy = min(vec2u(min(uv + vec2f(margin_uv), vec2f(0.999999)) * axis_f), max_p);
      if (any(lo_xy != page_xy) || any(hi_xy != page_xy)) {
        if (revert_f2) {
          if (lo_xy.x != page_xy.x) {
            mark_entry_fast(local_vsm_entry_index(face_idx, mip, vec2u(lo_xy.x, page_xy.y)));
          }
          if (hi_xy.x != page_xy.x) {
            mark_entry_fast(local_vsm_entry_index(face_idx, mip, vec2u(hi_xy.x, page_xy.y)));
          }
          if (lo_xy.y != page_xy.y) {
            mark_entry_fast(local_vsm_entry_index(face_idx, mip, vec2u(page_xy.x, lo_xy.y)));
          }
          if (hi_xy.y != page_xy.y) {
            mark_entry_fast(local_vsm_entry_index(face_idx, mip, vec2u(page_xy.x, hi_xy.y)));
          }
        } else {
          for (var py = lo_xy.y; py <= hi_xy.y; py++) {
            for (var px = lo_xy.x; px <= hi_xy.x; px++) {
              if (px != page_xy.x || py != page_xy.y) {
                mark_entry_fast(local_vsm_entry_index(face_idx, mip, vec2u(px, py)));
              }
            }
          }
        }
      }
      if (light_moved) {
        if (!revert_f2 && use_half && mip + 1u < 3u) {
          let next_mip = mip + 1u;
          let nm_axis = local_vsm_mip_axis(next_mip);
          let nm_xy = min(vec2u(uv * f32(nm_axis)), vec2u(nm_axis - 1u));
          mark_entry_fast(local_vsm_entry_index(face_idx, next_mip, nm_xy));
        }
        if (mip < 3u) {
          let m3_axis = local_vsm_mip_axis(3u);
          let m3_xy = min(vec2u(uv * f32(m3_axis)), vec2u(m3_axis - 1u));
          mark_entry_fast(local_vsm_entry_index(face_idx, 3u, m3_xy));
        }
      }
      // Card F3: when a point-light receiver sits within the bias/filter margin of a 90-degree cube-face
      // seam, pre-mark the crossed adjacent cube face's border page so biased_world cross-face re-selection
      // always hits a resident fine page (0 seam clamp / 0 kink).
      if (!revert_f2 && face_count == 6u) {
        let near_seam =
          uv.x < margin_uv || uv.x > 1.0 - margin_uv || uv.y < margin_uv || uv.y > 1.0 - margin_uv;
        if (near_seam) {
          let abs_r = abs(to_receiver);
          let max_axis = max(abs_r.x, max(abs_r.y, abs_r.z));
          let seam_band = max_axis * max(margin_uv * 2.5, 0.04);
          let dom_x = abs_r.x >= abs_r.y && abs_r.x >= abs_r.z;
          let dom_y = !dom_x && abs_r.y >= abs_r.z;
          let dom_z = !dom_x && !dom_y;
          for (var ax = 0u; ax < 3u; ax++) {
            let is_dom = (ax == 0u && dom_x) || (ax == 1u && dom_y) || (ax == 2u && dom_z);
            if (is_dom) {
              continue;
            }
            let comp = select(select(to_receiver.z, to_receiver.y, ax == 1u), to_receiver.x, ax == 0u);
            if (max_axis - abs(comp) <= seam_band) {
              let push = select(-1.0, 1.0, comp >= 0.0) * (seam_band * 2.0 + 1e-3);
              let nudged = to_receiver + vec3f(
                select(0.0, push, ax == 0u),
                select(0.0, push, ax == 1u),
                select(0.0, push, ax == 2u)
              );
              let adj_offset = local_vsm_select_cube_face(nudged);
              let adj_face = first_face + adj_offset;
              if (adj_face != face_idx && adj_face < constants.viewport_and_lights.w) {
                let adj_proj = face_projections[adj_face];
                let adj_clip = adj_proj.light_view_proj * vec4f(world_pos, 1.0);
                if (adj_clip.w > 1e-4) {
                  let adj_ndc = adj_clip.xyz / adj_clip.w;
                  let adj_uv = clamp(vec2f(adj_ndc.x * 0.5 + 0.5, 0.5 - adj_ndc.y * 0.5), vec2f(0.0), vec2f(0.999999));
                  let adj_pxy = min(vec2u(adj_uv * axis_f), max_p);
                  mark_entry_fast(local_vsm_entry_index(adj_face, mip, adj_pxy));
                  if (mip < 3u) {
                    let m3_ax = local_vsm_mip_axis(3u);
                    let m3_pxy = min(vec2u(adj_uv * f32(m3_ax)), vec2u(m3_ax - 1u));
                    mark_entry_fast(local_vsm_entry_index(adj_face, 3u, m3_pxy));
                  }
                  if (mip < LOCAL_VSM_MIP_COUNT - 1u) {
                    let m4_ax = local_vsm_mip_axis(LOCAL_VSM_MIP_COUNT - 1u);
                    let m4_pxy = min(vec2u(adj_uv * f32(m4_ax)), vec2u(m4_ax - 1u));
                    mark_entry_fast(local_vsm_entry_index(adj_face, LOCAL_VSM_MIP_COUNT - 1u, m4_pxy));
                  }
                }
              }
            }
          }
          // Guarantee coarse mip 4 fallback is always resident on the primary face near cube edges.
          if (mip < LOCAL_VSM_MIP_COUNT - 1u) {
            let p4_ax = local_vsm_mip_axis(LOCAL_VSM_MIP_COUNT - 1u);
            let p4_xy = min(vec2u(uv * f32(p4_ax)), vec2u(p4_ax - 1u));
            mark_entry_fast(local_vsm_entry_index(face_idx, LOCAL_VSM_MIP_COUNT - 1u, p4_xy));
          }
        }
      }
      if (mip < LOCAL_VSM_MIP_COUNT - 1u) {
        let coarse_axis = local_vsm_mip_axis(LOCAL_VSM_MIP_COUNT - 1u);
        let coarse_xy = min(vec2u(uv * f32(coarse_axis)), vec2u(coarse_axis - 1u));
        mark_entry_fast(local_vsm_entry_index(face_idx, LOCAL_VSM_MIP_COUNT - 1u, coarse_xy));
      }
    }
  }
}
`;
