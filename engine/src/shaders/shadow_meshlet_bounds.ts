import { SHADOW_BOUNDS_WRITE_WGSL } from "../gpu/GpuShadowBoundsAbi.js";
import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../gpu/ViewGeometryAbi.js";
import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";
import { VSM_DEPTH_DEFERRAL_WGSL, VSM_MAX_CLIP_LEVELS } from "../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm/vsm_page_table.js";
import { VSM_WPO_WEIGHT_WGSL } from "./vsm/vsm_foliage_wpo.js";
import { vsmCullAuxReadWgsl } from "./vsm/vsm_cull_aux.js";

/**
 * Tight descriptor bounds + Card H2 (VSM 2.0) 3-stage front-loaded culling in 5 <= 15 storage bindings:
 *   - 3D light-space AABB (light_xy + light_z in reserved.xy)
 *   - Stage 1: 6-level 2-bit HPB dirty overlap
 *   - Stage 2: SMRT search-envelope dilated 8x4 ReceiverMask overlap
 *   - Stage 3: Conservative caster_max_rz >= page_receiver_min_rz depth rejection
 * Culled clusters write `valid = 2u` (transparent shadow casters write `valid = 3u`) with 0 failure flag.
 */
export const SHADOW_MESHLET_BOUNDS_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${RESIDENT_CLUSTER_WGSL}
${SHADOW_BOUNDS_WRITE_WGSL}
${VSM_PAGE_TABLE_WGSL}
${VSM_DEPTH_DEFERRAL_WGSL}
${VSM_WPO_WEIGHT_WGSL}
${vsmCullAuxReadWgsl("vsm_cull_aux")}
struct Constants {
  light_view: mat4x4f,
  control: vec4u, // x: capacity, y: maxGroupsX, z: clipLevels (0 = no cull aux), w: pagesPerAxis
  wpo_origin_dist: vec4f,
  wpo_control: vec4f, // x: separate, y: fadeRatio, z: windMaxDisp, w: reserved
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
}
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read> work_queue: ViewClusterQueueRead;
@group(0) @binding(2) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(3) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(4) var<storage, read_write> bounds: ShadowBoundsQueue;
@group(0) @binding(5) var<storage, read> vsm_cull_aux: array<u32>;
@group(1) @binding(0) var<storage, read_write> dispatch: array<u32>;
@group(1) @binding(1) var<storage, read> dirty: array<u32>;

fn shadow_subcell_mask_for_rect(rel_lo: vec2f, rel_hi: vec2f) -> u32 {
  let sx0 = u32(clamp(floor(rel_lo.x * 8.0), 0.0, 7.0));
  let sx1 = u32(clamp(floor(rel_hi.x * 8.0), 0.0, 7.0));
  let sy0 = u32(clamp(floor(rel_lo.y * 4.0), 0.0, 3.0));
  let sy1 = u32(clamp(floor(rel_hi.y * 4.0), 0.0, 3.0));
  let x_bits = ((1u << (sx1 - sx0 + 1u)) - 1u) << sx0;
  var mask = 0u;
  for (var sy = sy0; sy <= sy1; sy++) {
    mask |= x_bits << (sy * 8u);
  }
  return mask;
}

// Conservative 3-stage VSM 2.0 front-loaded cull using single packed vsm_cull_aux binding.
// Returns true if the cluster may contribute to at least one dirty page, false if provably culled.
fn shadow_survives_vsm_cull_aux(
  projected: vec4f,
  min_light_z: f32,
  is_dynamic_wpo: bool,
  separate: bool
) -> bool {
  let clip_levels = constants.control.z;
  let pages = constants.control.w;
  if (clip_levels == 0u || pages == 0u || !vsm_cull_aux_valid()) {
    return true;
  }
  // If any coarse mip-5 page is dirty, never fine-cull (coarse spans the full clip).
  let required_dirty_mask = select(3u, 1u, separate && !is_dynamic_wpo);
  let has_depth = (vsm_cull_aux[11] & 2u) != 0u;
  let depth_margin = max(abs(min_light_z) * 0.0005, 0.02);

  for (var level = 0u; level < clip_levels; level++) {
    let clip = constants.clips[level];
    if (clip.z <= 0.0) {
      continue;
    }
    let page_world = clip.z / f32(pages);
    let window_min = vsm_window_minimum(clip, 0u, pages);
    let window_max = window_min + vec2i(i32(pages) - 1);
    let raw_lo = vec2i(floor(projected.xy / page_world));
    let raw_hi = vec2i(floor(projected.zw / page_world));
    if (raw_hi.x < window_min.x || raw_lo.x > window_max.x ||
        raw_hi.y < window_min.y || raw_lo.y > window_max.y) {
      continue;
    }
    // If coarse mip-5 page is dirty in this clip, survive conservatively (coarse spans the full clip).
    if ((vsm_cull_aux_coarse_dirty(level) & required_dirty_mask) != 0u) {
      return true;
    }
    // Check fine L5 summary in HPB: if no page in this clip is dirty for this caster type, skip clip.
    let l5_bits = vsm_cull_aux_read_hpb(level, 5u, 0u, 0u) |
      vsm_cull_aux_read_hpb(level, 5u, 1u, 0u) |
      vsm_cull_aux_read_hpb(level, 5u, 0u, 1u) |
      vsm_cull_aux_read_hpb(level, 5u, 1u, 1u);
    if ((l5_bits & required_dirty_mask) == 0u) {
      continue;
    }
    let lo = max(raw_lo, window_min);
    let hi = min(raw_hi, window_max);
    // Stage 1: 6-level 2-bit HPB dirty overlap test.
    let hpb_bits = vsm_cull_aux_hpb_overlap(level, lo, hi, pages);
    if ((hpb_bits & required_dirty_mask) == 0u) {
      continue;
    }
    // A retained atlas page must remain complete when an oblique sample
    // later crosses a previously unused receiver subcell. Dirty page HPB
    // still removes unrelated clusters; only receiver-dependent omission
    // inside an actual dirty page is disabled for complete page content.
    if (vsm_cull_aux[11]&8u)!=0u{return true;}
    // Stage 2 & 3: SMRT-dilated 8x4 ReceiverMask + conservative receiver_min_rz depth test on small footprints.
    let span = hi - lo + vec2i(1);
    if (span.x > 4 || span.y > 4) {
      return true;
    }
    for (var py = lo.y; py <= hi.y; py++) {
      for (var px = lo.x; px <= hi.x; px++) {
        let sx = vsm_floor_mod(px, pages);
        let sy = vsm_floor_mod(py, pages);
        if ((vsm_cull_aux_read_hpb(level, 0u, sx, sy) & required_dirty_mask) == 0u) {
          continue;
        }
        let vp = vsm_page_entry_index(level, 0u, sx, sy, pages);
        let dilated_mask = vsm_cull_aux_dilated_mask(vp);
        if (dilated_mask == 0u) {
          continue;
        }
        let page_min_xy = vec2f(f32(px), f32(py)) * page_world;
        let rel_lo = clamp((projected.xy - page_min_xy) / page_world, vec2f(0.0), vec2f(0.999999));
        let rel_hi = clamp((projected.zw - page_min_xy) / page_world, vec2f(0.0), vec2f(0.999999));
        let sub_mask = shadow_subcell_mask_for_rect(rel_lo, rel_hi);
        if ((dilated_mask & sub_mask) == 0u) {
          continue;
        }
        if (has_depth) {
          let max_recv_ord = vsm_cull_aux_dilated_max_light_z_ordered(vp);
          if (max_recv_ord != 0u) {
            let max_recv_light_z = vsm_decode_ordered_depth(max_recv_ord);
            // Reverse-Z equivalence: caster_max_rz < page_receiver_min_rz <=> min_light_z > max_recv_light_z.
            if (min_light_z > max_recv_light_z + depth_margin) {
              continue;
            }
          }
        }
        return true;
      }
    }
  }
  return false;
}

@compute @workgroup_size(1)
fn begin() {
  let count = work_queue.control.count;
  bounds.header.count = min(count, constants.control.x);
  bounds.header.capacity = constants.control.x;
  bounds.header.generation = work_queue.control.generation;
  atomicStore(&bounds.header.invalid, work_queue.control.status |
    select(0u, 1u, count > constants.control.x || count > arrayLength(&bounds.elements)));
  let groups = select((bounds.header.count + 63u) / 64u, 0u, dirty[1] == 0u);
  dispatch[0] = min(groups, constants.control.y);
  dispatch[1] = (groups + constants.control.y - 1u) / constants.control.y;
  dispatch[2] = 1u;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x + id.y * constants.control.y * 64u;
  if slot >= bounds.header.count { return; }
  bounds.elements[slot] = ShadowMeshletBounds(vec4f(0.0), 0u, 0u, vec2u(0u));
  let cluster_ref = work_queue.refs[slot];
  if cluster_ref.instance_slot >= arrayLength(&instances) || cluster_ref.descriptor_slot >= resident_heap[0] {
    atomicOr(&bounds.header.invalid, 1u); return;
  }
  let hot_inst = instances[cluster_ref.instance_slot];
  if !hot_instance_active(hot_inst) || (hot_inst.flags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) == 0u {
    atomicOr(&bounds.header.invalid, 1u); return;
  }
  let is_transparent = (hot_inst.flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
  let c_cull = hot_cull_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let low = c_cull.bounds_min;
  let high = c_cull.bounds_max;
  let triangles = (resident_heap[cluster_ref.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 3u] >> 8u) & 255u;
  let object_to_world = hot_instance_object_to_world(hot_inst);
  let transform = constants.light_view * object_to_world;
  let center3 = (transform * vec4f((low + high) * 0.5, 1.0)).xyz;
  let half_extent = (high - low) * 0.5;
  var radius3 = abs(transform[0].xyz) * half_extent.x + abs(transform[1].xyz) * half_extent.y + abs(transform[2].xyz) * half_extent.z;
  let wpo_w = vsm_wpo_weight(
    object_to_world[3].xyz,
    hot_inst.flags,
    constants.wpo_origin_dist,
    constants.wpo_control.z,
    constants.wpo_control.y
  );
  if (wpo_w > 0.0) {
    let wind_pad = constants.wpo_control.z * wpo_w;
    radius3 += vec3f(
      length(vec3f(constants.light_view[0].x, constants.light_view[1].x, constants.light_view[2].x)),
      length(vec3f(constants.light_view[0].y, constants.light_view[1].y, constants.light_view[2].y)),
      length(vec3f(constants.light_view[0].z, constants.light_view[1].z, constants.light_view[2].z))
    ) * wind_pad;
  }
  // Conservative f32 rounding margin for the composed affine projection.
  let local_magnitude = abs((low + high) * 0.5) + half_extent;
  let world_magnitude = abs(object_to_world[0].xyz) * local_magnitude.x +
    abs(object_to_world[1].xyz) * local_magnitude.y + abs(object_to_world[2].xyz) * local_magnitude.z + abs(object_to_world[3].xyz);
  let light_magnitude3 = abs(constants.light_view[0].xyz) * world_magnitude.x +
    abs(constants.light_view[1].xyz) * world_magnitude.y + abs(constants.light_view[2].xyz) * world_magnitude.z + abs(constants.light_view[3].xyz);
  let margin3 = (light_magnitude3 + vec3f(1.0)) * 0.000004;
  let projected = vec4f(center3.xy - radius3.xy - margin3.xy, center3.xy + radius3.xy + margin3.xy);
  let min_light_z = center3.z - radius3.z - margin3.z;
  let max_light_z = center3.z + radius3.z + margin3.z;
  if !all(abs(projected) <= vec4f(3.402823466e38)) || abs(min_light_z) > 3.402823466e38 || abs(max_light_z) > 3.402823466e38 {
    atomicOr(&bounds.header.invalid, 1u);
    return;
  }
  let light_z_bits = vec2u(bitcast<u32>(min_light_z), bitcast<u32>(max_light_z));
  if (is_transparent) {
    // Card H2 Pillar 4: optically absorbing transparent casters bypass opaque depth VSM (valid = 3u)
    // and cast physical dual-interface Fresnel + Beer-Lambert RGB tinted shadows via Merged-CWBVH-8.
    bounds.elements[slot] = ShadowMeshletBounds(projected, triangles, 3u, light_z_bits);
    return;
  }
  let is_dynamic_wpo = wpo_w > 0.0 || (hot_inst.flags & ${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u) != 0u;
  let separate = constants.wpo_control.x != 0.0;
  let survives = shadow_survives_vsm_cull_aux(projected, min_light_z, is_dynamic_wpo, separate);
  bounds.elements[slot] = ShadowMeshletBounds(projected, triangles, select(2u, 1u, survives), light_z_bits);
}
`;
