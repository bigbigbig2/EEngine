import { VSM_MAX_CLIP_LEVELS } from "../../gpu/GpuVsmProjectionAbi.js";
/** WGSL helpers shared by demand, allocation and sampling stages. */
export const VSM_PAGE_TABLE_WGSL = /* wgsl */ `
const VSM_INVALID_SLOT: u32 = 0xffffffffu;
const VSM_PAGE_ALLOCATED: u32 = 1u;
const VSM_PAGE_GENERATION_VALID: u32 = 8u;
const VSM_CLIP_LEVELS: u32 = ${VSM_MAX_CLIP_LEVELS}u;

fn vsm_storage_axis(pages: u32, mip: u32) -> u32 {
  let axis = max(1u, pages >> mip);
  return select(axis, axis * 2u, mip == 5u);
}

struct VsmPageEntry {
  slot_x: u32,
  slot_y: u32,
  mip: u32,
  flags: u32,
  generation: u32,
  fallback_mip: u32,
  reserved_0: u32,
  projection_epoch: u32,
  world_x: i32,
  world_y: i32,
  content_namespace: u32,
  deferred_caster_depth: u32,
};

struct VsmMetaEntry {
  virtual_page: u32,
  mip: u32,
  last_visited: u32,
  flags: u32,
  generation: u32,
  owner: u32,
  reserved_0: u32,
  dirty_since: u32, // first invalidation frame; cleared only after complete page publication
};

fn vsm_entries_per_clip_level(pages_per_axis: u32) -> u32 {
  let coarse = vsm_storage_axis(pages_per_axis, 5u);
  return pages_per_axis * pages_per_axis + coarse * coarse;
}

fn vsm_page_entry_index(level: u32, mip: u32, page_x: u32, page_y: u32,
  pages_per_axis: u32) -> u32 {
  let offset = level * vsm_entries_per_clip_level(pages_per_axis) +
    select(0u, pages_per_axis * pages_per_axis, mip == 5u);
  return offset + page_y * vsm_storage_axis(pages_per_axis, mip) + page_x;
}

fn vsm_page_entry_coordinates(index: u32, pages_per_axis: u32) -> vec4u {
  let per_level = vsm_entries_per_clip_level(pages_per_axis);
  let local = index % per_level;
  let mip = select(0u, 5u, local >= pages_per_axis * pages_per_axis);
  let plane_local = local - select(0u, pages_per_axis * pages_per_axis, mip == 5u);
  let axis = vsm_storage_axis(pages_per_axis, mip);
  return vec4u(index / per_level, mip, plane_local % axis, plane_local / axis);
}

fn vsm_page_is_current(entry: VsmPageEntry, generation: u32) -> bool {
  return (entry.flags & VSM_PAGE_ALLOCATED) != 0u &&
    (entry.flags & VSM_PAGE_GENERATION_VALID) != 0u && entry.generation == generation;
}

fn vsm_floor_mod(value: i32, axis: u32) -> u32 {
  let divisor = i32(axis);
  let remainder = value % divisor;
  return u32(remainder + select(0, divisor, remainder < 0));
}
fn vsm_world_page_entry_index(level: u32, mip: u32, world: vec2i, pages: u32) -> u32 {
  let axis = vsm_storage_axis(pages, mip);
  return vsm_page_entry_index(level, mip, vsm_floor_mod(world.x, axis), vsm_floor_mod(world.y, axis), pages);
}
fn vsm_world_page(light_xy: vec2f, clip: vec4f, mip: u32, pages: u32) -> vec2i {
  return vec2i(floor(light_xy / (clip.z / f32(max(1u, pages >> mip)))));
}
fn vsm_window_minimum(clip: vec4f, mip: u32, pages: u32) -> vec2i {
  if (mip == 5u) {
    // Cover every coarse cell intersecting the original fine window.
    let fine_center = clip.xy + vec2f(clip.z * 0.5);
    let fine_min = vec2i(floor(fine_center / (clip.z / f32(pages)))) - vec2i(i32(pages / 2u));
    return vec2i(floor(vec2f(fine_min) / 32.0));
  }
  let axis = max(1u, pages >> mip);
  let center = clip.xy + vec2f(clip.z * 0.5);
  return vec2i(floor(center / (clip.z / f32(axis)))) - vec2i(i32(axis / 2u));
}
fn vsm_window_size(clip: vec4f, mip: u32, pages: u32) -> vec2i {
  if (mip == 5u) {
    let fine_min = vsm_window_minimum(clip, 0u, pages);
    let last = vec2i(floor(vec2f(fine_min + vec2i(i32(pages) - 1)) / 32.0));
    return last - vsm_window_minimum(clip, mip, pages) + vec2i(1);
  }
  return vec2i(i32(max(1u, pages >> mip)));
}
fn vsm_world_in_window(world: vec2i, clip: vec4f, mip: u32, pages: u32) -> bool {
  let minimum = vsm_window_minimum(clip, mip, pages);
  return all(world >= minimum) && all(world < minimum + vsm_window_size(clip, mip, pages));
}
// Timberdoodle clip_info_from_uvs active distance branch, Apache-2.0,
// 1987cf3b8ddda42585d2470bb5806efbc96c6cae. clip.z is FULL extent here.
fn vsm_select_clip(distance: f32, base_extent: f32, bias: f32, levels: u32, pages: u32) -> u32 {
  let base_scale = base_extent * 0.5 * f32(pages - 2u) / f32(pages);
  return u32(clamp(ceil(log2(max(distance, 1e-20) / base_scale * bias)),
    1.0, f32(min(levels, VSM_CLIP_LEVELS) - 1u)));
}

fn vsm_transition_weight(distance: f32, level: u32, base_extent: f32,
  bias: f32, levels: u32, pages: u32, ratio: f32) -> f32 {
  if (level + 1u >= levels || ratio <= 0.0) { return 0.0; }
  let boundary = base_extent * 0.5 * f32(pages - 2u) / f32(pages) * exp2(f32(level)) / bias;
  return smoothstep(boundary * (1.0 - ratio), boundary, distance);
}

fn vsm_key_matches(entry: VsmPageEntry, world: vec2i, identity: vec4u) -> bool {
  return entry.world_x == world.x && entry.world_y == world.y &&
    entry.projection_epoch == identity.x && entry.content_namespace == identity.y;
}
fn vsm_page_slot(entry: VsmPageEntry) -> vec2u {
  return vec2u(entry.slot_x, entry.slot_y);
}

fn vsm_invalid_slot() -> u32 { return VSM_INVALID_SLOT; }
`;
