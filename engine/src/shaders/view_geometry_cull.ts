import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { GPU_WORLD_INSTANCE_BOUNDS_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_GROUP_EMPTY_SLOT, GPU_INSTANCE_GROUP_WGSL } from "../gpu/GpuInstanceGroups.js";
import { HIERARCHY_LOD_WGSL, hierarchyShadowLodWgsl } from "./hierarchy_lod.js";
import { SHADOW_TILE_QUERY_WGSL } from "./shadow_tile_domain.js";
import {
  subgroupDirectivesWgsl,
  unorderedCompactBoolWgsl,
  unorderedCompactLdsWgsl,
  type WebGpuGeometryCapabilities
} from "./subgroup_primitives.js";

export const VIEW_CULL_SETTINGS_WORDS = 12;
export const VIEW_CULL_SETTINGS_BYTES = VIEW_CULL_SETTINGS_WORDS * 4;

const DEFAULT_CULL_CAPS: Pick<
  WebGpuGeometryCapabilities,
  "subgroups" | "subgroupId" | "subgroupUniformity"
> = Object.freeze({
  subgroups: false,
  subgroupId: false,
  subgroupUniformity: false
});

const CULL_SETTINGS_WGSL = /* wgsl */ `
struct ViewCullSettings {
  // x: group_count, y: high_water, z: max_groups_per_dim, w: mode_bits (bit1=shadow_mode, bit2=impostor_mode)
  counts: vec4u,
  // x: required_flags, y: excluded_flags, z: visible_groups_capacity, w: visible_slots_capacity
  flags: vec4u,
  // x: conservative world-space wind displacement pad (meters),
  // y: min_instance_pixels, z: impostor_switch_pixels (0 disables), w: impostor_hysteresis [0, 0.45]
  wind: vec4f,
}

struct VisibleIndexList {
  count: atomic<u32>,
  items: array<u32>,
}

struct VisibleIndexListRead {
  count: u32,
  items: array<u32>,
}

fn cull_write_dispatch_2d(
  out: ptr<storage, array<u32>, read_write>,
  offset: u32,
  groups: u32,
  max_dim: u32
) {
  let limit = max(max_dim, 1u);
  let x = min(groups, limit);
  (*out)[offset] = x;
  (*out)[offset + 1u] = select(0u, (groups + max(x, 1u) - 1u) / max(x, 1u), groups != 0u);
  (*out)[offset + 2u] = select(0u, 1u, groups != 0u);
  (*out)[offset + 3u] = 0u;
}
`;

const FRUSTUM_AABB_TEST_WGSL = /* wgsl */ `
fn cull_world_aabb_visible(
  world_min: vec3f,
  world_max: vec3f,
  view: ptr<uniform, EEngineHierarchyView>,
  static_only: bool
) -> bool {
  let center = (world_min + world_max) * 0.5;
  let extent = (world_max - world_min) * 0.5;
  if ((*view).orthographic.w != 0.0 && !hierarchy_shadow_aabb_requested_layer(world_min, world_max, static_only)) {
    return false;
  }
  for (var i = 0u; i < 6u; i++) {
    let plane = (*view).frustum_planes[i];
    let guard = (dot(abs(plane.xyz), abs(center)) + abs(plane.w)) * 0.0000019073486328125;
    if (dot(plane.xyz, center) + plane.w + dot(abs(plane.xyz), extent) < -guard) {
      return false;
    }
  }
  return true;
}
`;

/**
 * Coarse 64-instance spatial group frustum/shadow/flag pre-cull.
 * Wave 4: arbitrary-width `subgroups` 0-barrier compaction (2-barrier Core fallback),
 * replacing the legacy 12-barrier Hillis-Steele scan.
 */
export function viewGeometryCullGroupsWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId" | "subgroupUniformity"> = DEFAULT_CULL_CAPS
): string {
  return /* wgsl */ `
${subgroupDirectivesWgsl(caps)}${GPU_INSTANCE_GROUP_WGSL}
${hierarchyShadowLodWgsl()}
${SHADOW_TILE_QUERY_WGSL.replace("@group(2) @binding(15)", "@group(0) @binding(3)")}
${CULL_SETTINGS_WGSL}
${FRUSTUM_AABB_TEST_WGSL}

@group(0) @binding(0) var<uniform> view: EEngineHierarchyView;
@group(0) @binding(1) var<uniform> cull: ViewCullSettings;
@group(0) @binding(2) var<storage, read> groups: array<EEngineInstanceGroup>;
@group(0) @binding(4) var<storage, read_write> visible_groups: VisibleIndexList;

var<workgroup> group_has_work: u32;
${unorderedCompactLdsWgsl(caps, "grp_cmp")}

@compute @workgroup_size(64)
fn cull_groups(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane == 0u) {
    let shadow_active = (cull.counts.w & 2u) == 0u || shadow_domain_any_selected();
    group_has_work = select(0u, 1u, shadow_active);
  }
  if (workgroupUniformLoad(&group_has_work) == 0u) {
    return;
  }

  let group_id = (workgroup.x + workgroup.y * grid.x) * 64u + lane;
  var keep = false;
  if (group_id < cull.counts.x && group_id < arrayLength(&groups)) {
    let group = groups[group_id];
    let count = eengine_instance_group_count(group);
    let flags_union = group.flags_union;
    let flags_and = eengine_instance_group_flags_and(group);
    let required = cull.flags.x;
    let excluded = cull.flags.y & 0xffffu;
    if (
      count > 0u &&
      (flags_union & ${GPU_INSTANCE_FLAGS.Active}u) != 0u &&
      (flags_union & required) == required &&
      (flags_and & excluded) == 0u
    ) {
      let is_shadow = view.orthographic.w != 0.0;
      let group_has_wind = (flags_union & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u;
      let group_has_dynamic = (flags_union & (${GPU_INSTANCE_FLAGS.WindAnimated}u | ${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)) != 0u;
      let wind_pad = select(
        select(0.0, max(cull.wind.x, 0.0), group_has_wind),
        select(0.0, max(shadow_tiles.wpo_control.z, 0.0), group_has_wind),
        is_shadow
      );
      let static_only = is_shadow && !group_has_dynamic;
      if (
        eengine_instance_group_unbounded(group) ||
        cull_world_aabb_visible(group.aabb_min - vec3f(wind_pad), group.aabb_max + vec3f(wind_pad), &view, static_only)
      ) {
        keep = true;
      }
    }
  }

  ${unorderedCompactBoolWgsl(caps, "grp_cmp", "keep", "&visible_groups.count", "grp_dst")}
  if (keep) {
    if (grp_dst < cull.flags.z && grp_dst < arrayLength(&visible_groups.items)) {
      visible_groups.items[grp_dst] = group_id;
    }
  }
}
`;
}

export const VIEW_GEOMETRY_CULL_GROUPS_WGSL = viewGeometryCullGroupsWgsl(DEFAULT_CULL_CAPS);

/**
 * Translates GPU-compacted visible group / visible slot / patch slot counts into
 * 2D indirect compute dispatch arguments (zero workgroups when count == 0).
 */
export const VIEW_GEOMETRY_CULL_PREPARE_WGSL = /* wgsl */ `
${CULL_SETTINGS_WGSL}

@group(0) @binding(0) var<uniform> cull: ViewCullSettings;
@group(0) @binding(1) var<storage, read> visible_groups: VisibleIndexListRead;
@group(0) @binding(2) var<storage, read> visible_slots: VisibleIndexListRead;
@group(0) @binding(3) var<storage, read> impostor_slots: VisibleIndexListRead;
@group(0) @binding(4) var<storage, read_write> cull_dispatch: array<u32>;

@compute @workgroup_size(1)
fn prepare_cull_instances_dispatch() {
  let group_count = min(visible_groups.count, cull.flags.z);
  cull_write_dispatch_2d(&cull_dispatch, 0u, group_count, cull.counts.z);
}
`;

/**
 * Fine per-instance frustum/shadow/flag cull, dispatched indirectly with one
 * 64-lane workgroup per surviving spatial group. Reads world-published 64 B
 * `EEngineWorldInstanceBounds` (published once per InstanceDelta by GpuScene)
 * instead of 160 B `EEngineInstanceRecord` with zero repeated world-AABB or
 * world-sphere transforms across Main, Transparent, Sun VSM, Local VSM, and
 * Precipitation views.
 * Wave 4: 0-barrier arbitrary-width `subgroups` compaction (2-barrier Core fallback).
 */
export function viewGeometryCullInstancesWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId" | "subgroupUniformity"> = DEFAULT_CULL_CAPS,
  shadowAware = true
): string {
  const shadowHeader = shadowAware
    ? `${hierarchyShadowLodWgsl()}
${SHADOW_TILE_QUERY_WGSL.replace("@group(2) @binding(15)", "@group(0) @binding(4)")}`
    : `${HIERARCHY_LOD_WGSL}`;
  const shadowBoundsTest = shadowAware
    ? `  if (view.orthographic.w != 0.0 && !hierarchy_shadow_aabb_requested_layer(world - radius, world + radius, static_only)) {
    return false;
  }`
    : "";
  const shadowPreCull = shadowAware
    ? `      var static_only = false;
      var shadow_foliage_culled = false;
      if (view.orthographic.w != 0.0) {
        let wpo_w = shadow_wpo_weight(world_bounds_origin(wb), inst_flags);
        wind_pad = max(shadow_tiles.wpo_control.z, 0.0) * wpo_w;
        static_only = wpo_w <= 0.0 && (inst_flags & ${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u) == 0u;
        if ((inst_flags & ${GPU_INSTANCE_FLAGS.ForceImpostor}u) != 0u) {
          shadow_foliage_culled = true;
        }
        let ws_radius = wb.aabb_extent_radius.w;
        let ws_center = wb.sphere_center_origin_x.xyz;
        let ws_finite = ws_radius > 0.0;
        let max_at_dist = shadow_alpha_tested_max_dist();
        if (!shadow_foliage_culled && ws_finite && max_at_dist > 0.0 && (inst_flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u) {
          let cam_dist = length(ws_center - shadow_tiles.wpo_origin_dist.xyz) - ws_radius;
          if (cam_dist > max_at_dist) {
            shadow_foliage_culled = true;
          }
        }
        // Light-view instance-level dirty-tile & sub-texel shadow caster culling:
        // reject instances whose tight world sphere misses all dirty shadow pages or projects
        // strictly smaller than cull.wind.y texels in the finest dirty VSM page it intersects.
        if (!shadow_foliage_culled && ws_finite) {
          let padded_ws = EEngineWorldSphere(ws_center, ws_radius + wind_pad);
          let shadow_texel = hierarchy_shadow_texel_layer(padded_ws, static_only);
          if (shadow_texel >= 3.402823466e38) {
            shadow_foliage_culled = true;
          } else if (cull.wind.y > 0.0 && (padded_ws.radius * 2.0) < shadow_texel * cull.wind.y) {
            shadow_foliage_culled = true;
          }
        }
      }`
    : `      let static_only = false;
      let shadow_foliage_culled = false;`;
  return /* wgsl */ `
${subgroupDirectivesWgsl(caps)}${GPU_WORLD_INSTANCE_BOUNDS_WGSL}
${shadowHeader}
${CULL_SETTINGS_WGSL}

@group(0) @binding(0) var<uniform> view: EEngineHierarchyView;
@group(0) @binding(1) var<uniform> cull: ViewCullSettings;
@group(0) @binding(2) var<storage, read> group_members: array<u32>;
@group(0) @binding(3) var<storage, read> world_bounds: array<EEngineWorldInstanceBounds>;
@group(0) @binding(5) var<storage, read> visible_groups: VisibleIndexListRead;
@group(0) @binding(6) var<storage, read> impostor_prev_bitmap: array<u32>;
@group(0) @binding(7) var<storage, read_write> visible_slots: VisibleIndexList;
@group(0) @binding(8) var<storage, read_write> impostor_slots: VisibleIndexList;
@group(0) @binding(9) var<storage, read_write> visible_bitmap: array<atomic<u32>>;

var<workgroup> wg_group_valid: u32;
var<workgroup> wg_group_id: u32;
${unorderedCompactLdsWgsl(caps, "vis_cmp")}
${unorderedCompactLdsWgsl(caps, "imp_cmp")}

fn cull_precomputed_world_aabb_visible(wb: EEngineWorldInstanceBounds, wind_pad: f32, static_only: bool) -> bool {
  if (world_bounds_unbounded(wb)) {
    return true;
  }
  let world = wb.aabb_center_flags.xyz;
  let radius = wb.aabb_extent_radius.xyz + vec3f(wind_pad);
${shadowBoundsTest}
  for (var i = 0u; i < 6u; i++) {
    let plane = view.frustum_planes[i];
    let guard = (dot(abs(plane.xyz), abs(world)) + abs(plane.w)) * 0.0000019073486328125;
    if (dot(plane.xyz, world) + plane.w + dot(abs(plane.xyz), radius) < -guard) {
      return false;
    }
  }
  return true;
}

@compute @workgroup_size(64)
fn cull_instances(
  @builtin(workgroup_id) workgroup: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let visible_index = workgroup.x + workgroup.y * grid.x;
  if (lane == 0u) {
    if ((cull.counts.w & 8u) != 0u) {
      let shadow_active = ${shadowAware ? "(cull.counts.w & 2u) == 0u || shadow_domain_any_selected()" : "true"};
      let ok = shadow_active && visible_index < cull.counts.x;
      wg_group_valid = select(0u, 1u, ok);
      wg_group_id = visible_index;
    } else {
      let visible_group_count = min(visible_groups.count, cull.flags.z);
      let ok = visible_index < visible_group_count && visible_index < arrayLength(&visible_groups.items);
      wg_group_valid = select(0u, 1u, ok);
      wg_group_id = select(0u, visible_groups.items[visible_index], ok);
    }
  }
  if (workgroupUniformLoad(&wg_group_valid) == 0u) {
    return;
  }

  let group_id = wg_group_id;
  let member_index = group_id * 64u + lane;
  var slot = ${GPU_INSTANCE_GROUP_EMPTY_SLOT}u;
  var keep = false;
  var emit_impostor = false;

  if (member_index < arrayLength(&group_members)) {
    slot = group_members[member_index];
  }
  if (slot != ${GPU_INSTANCE_GROUP_EMPTY_SLOT}u && slot < cull.counts.y && slot < arrayLength(&world_bounds)) {
    let wb = world_bounds[slot];
    let inst_flags = world_bounds_flags(wb);
    let flags_ok =
      world_bounds_active(wb) &&
      (inst_flags & cull.flags.x) == cull.flags.x &&
      (inst_flags & cull.flags.y) == 0u;
    if (flags_ok) {
      var wind_pad = select(0.0, max(cull.wind.x, 0.0), (inst_flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u);
${shadowPreCull}
      if (!shadow_foliage_culled && cull_precomputed_world_aabb_visible(wb, wind_pad, static_only)) {
        let word = slot >> 5u;
        let bit = 1u << (slot & 31u);
        let is_main_perspective =
          (cull.counts.w & 2u) == 0u && view.orthographic.y == 0.0 && view.orthographic.w == 0.0;
        var route_impostor = false;
        var small_culled = false;
        if (is_main_perspective) {
          let has_imp = (inst_flags & ${GPU_INSTANCE_FLAGS.HasImpostor}u) != 0u;
          let need_proj = (has_imp && cull.wind.z > 0.0) || (!has_imp && cull.wind.y > 0.0);
          if (need_proj) {
            let ws_radius = wb.aabb_extent_radius.w;
            if (ws_radius > 0.0) {
              let dist = length(wb.sphere_center_origin_x.xyz - view.camera_position.xyz);
              let proj_scale = view.sse.y * abs(view.sse.z) * 0.5;
              let proj_px = (ws_radius * 2.0 * proj_scale) / max(dist, 0.01);
              if (has_imp && cull.wind.z > 0.0) {
                let was_impostor =
                  word < arrayLength(&impostor_prev_bitmap) && (impostor_prev_bitmap[word] & bit) != 0u;
                let h = clamp(cull.wind.w, 0.0, 0.45);
                let low = cull.wind.z * (1.0 - h);
                let high = cull.wind.z * (1.0 + h);
                let force_imp = (inst_flags & ${GPU_INSTANCE_FLAGS.ForceImpostor}u) != 0u;
                let disable_imp = (inst_flags & ${GPU_INSTANCE_FLAGS.DisableImpostorSwitch}u) != 0u;
                route_impostor = !disable_imp && (force_imp || select(proj_px < low, proj_px <= high, was_impostor));
              } else if (!has_imp && cull.wind.y > 0.0 && proj_px < cull.wind.y) {
                small_culled = true;
              }
            }
          }
        }
        if (route_impostor) {
          if ((inst_flags & ${GPU_INSTANCE_FLAGS.ImpostorProxyFollower}u) == 0u) {
            emit_impostor = true;
          }
        } else if (!small_culled) {
          keep = true;
          if (word < arrayLength(&visible_bitmap)) {
            atomicOr(&visible_bitmap[word], bit);
          }
        }
      }
    }
  }

  ${unorderedCompactBoolWgsl(caps, "vis_cmp", "keep", "&visible_slots.count", "vis_dst")}
  if (keep) {
    if (vis_dst < cull.flags.w && vis_dst < arrayLength(&visible_slots.items)) {
      visible_slots.items[vis_dst] = slot;
    }
  }
  if ((cull.counts.w & 4u) != 0u) {
    ${unorderedCompactBoolWgsl(caps, "imp_cmp", "emit_impostor", "&impostor_slots.count", "imp_dst")}
    if (emit_impostor) {
      if (imp_dst < cull.flags.w && imp_dst < arrayLength(&impostor_slots.items)) {
        impostor_slots.items[imp_dst] = slot;
      }
    }
  }
}
`;
}

export const VIEW_GEOMETRY_CULL_INSTANCES_WGSL = viewGeometryCullInstancesWgsl(DEFAULT_CULL_CAPS);
