import { VSM_MAX_CLIP_LEVELS } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_SAMPLING_TYPES_WGSL } from "./vsm_sampling.js";
import { VSM_SPATIAL_FLAGS_WGSL } from "./vsm_spatial_coverage.js";
import { VSM_PAGE_FLAG_DYNAMIC_ONLY, VSM_PAGE_FLAG_STATIC_CACHED } from "./vsm_foliage_wpo.js";

/** Initialize the complete domain once; atomic mutation words maintain the
 * persistent 16B descriptors after raster/content commit. Window rejection is
 * owned by the sampling query, so an unused ring address remains MISSING.
 * R2.07: Strict per-page commitment & generation publication — unwritten dirty
 * or uncommitted pages NEVER reuse stale valid bits (always VSM_QUERY_DIRTY). */
export const VSM_SAMPLING_PUBLICATION_WGSL = /* wgsl */ `
${VSM_SAMPLING_TYPES_WGSL}
@group(0) @binding(0) var<uniform> constants: VsmSamplingConstants;
@group(0) @binding(1) var<storage, read> page_table: array<VsmPageEntry>;
@group(0) @binding(2) var<storage, read_write> descriptors: array<VsmSamplingDescriptor>;

@group(0) @binding(3) var<storage, read_write> mutations: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read> spatial_coverage: array<u32>;
@group(0) @binding(5) var<storage, read> requested_pages: array<u32>;
@group(0) @binding(6) var<storage, read_write> overflow_counters: array<atomic<u32>>;
${VSM_SPATIAL_FLAGS_WGSL}
override initialize: bool = false;
override refresh_spatial: bool = false;

fn vsm_publish_descriptor(index: u32) {
  let pages = max(1u, constants.dimensions.x);
  let per_clip = vsm_sampling_entries_per_clip(pages);
  let count = min(${VSM_MAX_CLIP_LEVELS}u, constants.control.x) * per_clip;
  if (index >= count || index >= arrayLength(&descriptors)) {
    return;
  }
  let level = index / per_clip;
  let local = index % per_clip;
  let mip = select(0u, 5u, local >= pages * pages);
  let axis = vsm_storage_axis(pages, mip);
  let plane_local = local - select(0u, pages * pages, mip == 5u);
  let storage_world = vec2i(i32(plane_local % axis), i32(plane_local / axis));
  let clip = constants.clip_origin_extent[level];
  let minimum = vsm_window_minimum(clip, mip, pages);
  let world = minimum + vec2i(
    i32(vsm_floor_mod(storage_world.x - minimum.x, axis)),
    i32(vsm_floor_mod(storage_world.y - minimum.y, axis)));
  var result = VsmSamplingDescriptor(0u, 0u, VSM_QUERY_MISSING, 0u);
  if (vsm_world_in_window(world, clip, mip, pages)) {
    result.status = VSM_QUERY_MISSING;
    let index = vsm_world_page_entry_index(level, mip, world, pages);
    if (index < arrayLength(&page_table)) {
      let entry = page_table[index];
      let comp_p1 = entry.fallback_mip >> 16u;
      if (comp_p1 != 0u && constants.dimensions.w > 0u) {
        let comp_slot = comp_p1 - 1u;
        result.slot_x = comp_slot % constants.dimensions.w;
        result.slot_y = comp_slot / constants.dimensions.w;
      } else {
        result.slot_x = entry.slot_x;
        result.slot_y = entry.slot_y;
      }
      result.status = select(VSM_QUERY_FINE, VSM_QUERY_COARSE, mip == 5u);
      if ((entry.flags & VSM_PAGE_ALLOCATED) == 0u) {
        result.status = VSM_QUERY_MISSING;
      } else if (entry.mip != mip || !vsm_key_matches(entry, world, constants.identity) ||
          !vsm_page_is_current(entry, constants.control.y)) {
        result.status = VSM_QUERY_STALE;
      } else if (
          entry.reserved_0 == 0u ||
          ((entry.flags & 6u) != 0u &&
            (entry.flags & ${VSM_PAGE_FLAG_DYNAMIC_ONLY | VSM_PAGE_FLAG_STATIC_CACHED}u) !=
              ${VSM_PAGE_FLAG_DYNAMIC_ONLY | VSM_PAGE_FLAG_STATIC_CACHED}u)
        ) {
        result.status = VSM_QUERY_DIRTY;
      }
    }
  }
  result.reserved = vsm_spatial_flags(index, count);
  descriptors[index] = result;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if initialize || refresh_spatial {
    if refresh_spatial || atomicLoad(&mutations[0]) == 0u { vsm_publish_descriptor(id.x); }
  } else {
    let word = id.x + 4u;
    let words = (min(${VSM_MAX_CLIP_LEVELS}u, constants.control.x) *
      vsm_sampling_entries_per_clip(max(1u, constants.dimensions.x)) + 31u) / 32u;
    if id.x >= words { return; }
    var bits = atomicExchange(&mutations[word], 0u);
    while bits != 0u {
      let bit = firstTrailingBit(bits);
      bits &= bits - 1u;
      vsm_publish_descriptor(id.x * 32u + bit);
    }
  }
}
@compute @workgroup_size(1)
fn finish_initialization() { atomicStore(&mutations[0], 1u); }

fn vsm_descriptor_is_empty(reserved: u32) -> bool {
  return (reserved & 5u) == 5u; // VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER
}

fn vsm_descriptor_valid_at(level: u32, mip: u32, center_xy: vec2f, pages: u32, count: u32) -> bool {
  let clip = constants.clip_origin_extent[level];
  let w = vsm_world_page(center_xy, clip, mip, pages);
  if (!vsm_world_in_window(w, clip, mip, pages)) { return false; }
  let idx = vsm_sampling_index(level, mip, w, pages);
  if (idx >= count || idx >= arrayLength(&descriptors)) { return false; }
  let d = descriptors[idx];
  if (vsm_descriptor_is_empty(d.reserved)) { return true; }
  return d.status == select(VSM_QUERY_FINE, VSM_QUERY_COARSE, mip == 5u);
}

// R2.07: Post-commit audit of screen-demanded pages vs published descriptors.
// Writes exact per-serial sampledMissing [14], sampledUnresolved [15], and peakSampledMissing [20].
@compute @workgroup_size(64)
fn audit_sampled_debt(@builtin(global_invocation_id) id: vec3u) {
  let pages = max(1u, constants.dimensions.x);
  let levels = min(${VSM_MAX_CLIP_LEVELS}u, constants.control.x);
  let per_clip = vsm_sampling_entries_per_clip(pages);
  let count = levels * per_clip;
  let words = (count + 31u) / 32u;
  if (id.x >= words || id.x >= arrayLength(&requested_pages)) { return; }
  var req = requested_pages[id.x];
  if (req == 0u) { return; }
  var missing = 0u;
  var unresolved = 0u;
  while (req != 0u) {
    let bit = firstTrailingBit(req);
    req &= req - 1u;
    let index = id.x * 32u + bit;
    if (index >= count || index >= arrayLength(&descriptors)) { continue; }
    let d = descriptors[index];
    if (vsm_descriptor_is_empty(d.reserved)) { continue; }
    let level = index / per_clip;
    let local = index % per_clip;
    let mip = select(0u, 5u, local >= pages * pages);
    let expected = select(VSM_QUERY_FINE, VSM_QUERY_COARSE, mip == 5u);
    if (d.status == expected) { continue; }
    missing++;
    let axis = vsm_storage_axis(pages, mip);
    let plane_local = local - select(0u, pages * pages, mip == 5u);
    let storage_world = vec2i(i32(plane_local % axis), i32(plane_local / axis));
    let clip = constants.clip_origin_extent[level];
    let minimum = vsm_window_minimum(clip, mip, pages);
    let world = minimum + vec2i(
      i32(vsm_floor_mod(storage_world.x - minimum.x, axis)),
      i32(vsm_floor_mod(storage_world.y - minimum.y, axis)));
    let page_world = clip.z / f32(max(1u, pages >> mip));
    let center_xy = (vec2f(world) + vec2f(0.5)) * page_world;
    var has_fallback = false;
    if (mip == 0u) {
      for (var try_lvl = level + 1u; try_lvl < levels && !has_fallback; try_lvl++) {
        if (vsm_descriptor_valid_at(try_lvl, 0u, center_xy, pages, count)) {
          has_fallback = true;
        }
      }
      for (var try_lvl = level; try_lvl < levels && !has_fallback; try_lvl++) {
        if (vsm_descriptor_valid_at(try_lvl, 5u, center_xy, pages, count)) {
          has_fallback = true;
        }
      }
    } else {
      for (var try_lvl = level + 1u; try_lvl < levels && !has_fallback; try_lvl++) {
        if (vsm_descriptor_valid_at(try_lvl, 5u, center_xy, pages, count)) {
          has_fallback = true;
        }
      }
    }
    if (!has_fallback) {
      unresolved++;
    }
  }
  if (missing > 0u) {
    let so_far = atomicAdd(&overflow_counters[14], missing) + missing;
    atomicMax(&overflow_counters[20], so_far);
  }
  if (unresolved > 0u) {
    atomicAdd(&overflow_counters[15], unresolved);
  }
}
`;
