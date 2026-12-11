import { VSM_DEPTH_DEFERRAL_WGSL, VSM_MAX_CLIP_LEVELS } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";
import { VSM_CASTER_DAMAGE_WGSL } from "./vsm_depth_bounds.js";
import { VSM_WPO_WEIGHT_WGSL } from "./vsm_foliage_wpo.js";

/** One writer per physical slot/page. Revoke content-ready, retain allocation
 * and the complete world/projection/generation identity. */
export const VSM_CASTER_INVALIDATION_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
${VSM_CASTER_DAMAGE_WGSL}
${VSM_DEPTH_DEFERRAL_WGSL}
${VSM_WPO_WEIGHT_WGSL}
struct Constants {
  light_view: mat4x4f,
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  dimensions: vec4u, // virtual axis, atlas axis, page size, gutter
  control: vec4u, // generation, resident slots
  parameters: vec4f,
  depth_range: vec4f,
  identity: vec4u,
}
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read_write> pages: array<VsmPageEntry>;
@group(0) @binding(2) var<storage, read_write> metas: array<VsmMetaEntry>;
@group(0) @binding(3) var<storage, read_write> content: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> damages: CasterDamages;
@group(0) @binding(6) var<storage, read> spatial_coverage: array<u32>;
@group(0) @binding(7) var<storage, read> cache_depth: array<vec4f>;
fn overlaps(xy: vec4f, low: vec2f, high: vec2f) -> bool {
  return all(xy.zw >= low) && all(xy.xy <= high);
}
@group(0) @binding(5) var<storage, read_write> descriptor_mutations: array<atomic<u32>>;
fn vsm_mark_descriptor(page: u32) {
  atomicOr(&descriptor_mutations[4u + page / 32u], 1u << (page % 32u));
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= min(constants.control.y, arrayLength(&metas))) { return; }
  let slot_meta = metas[id.x];
  if ((slot_meta.flags & 9u) != 9u || slot_meta.generation != constants.control.x || slot_meta.owner != id.x ||
      slot_meta.virtual_page >= arrayLength(&pages)) { return; }
  let entry = pages[slot_meta.virtual_page];
  if ((entry.flags & 9u) != 9u || entry.generation != constants.control.x ||
      entry.slot_y * constants.dimensions.y + entry.slot_x != id.x ||
      entry.projection_epoch != constants.identity.x || entry.content_namespace != constants.identity.y ||
      entry.mip != slot_meta.mip) { return; }
  let global_depth_invalid = atomicLoad(&damages.all_dirty) != 0u || atomicLoad(&damages.invalid) != 0u;
  var static_dirty = global_depth_invalid;
  var dynamic_dirty = false;
  let count = atomicLoad(&damages.count);
  if (count > arrayLength(&damages.records)) { static_dirty = true; }
  var debt = entry.deferred_caster_depth;
  if (!static_dirty) {
    let coordinate = vsm_page_entry_coordinates(slot_meta.virtual_page, constants.dimensions.x);
    let page_world = constants.clips[min(coordinate.x, ${VSM_MAX_CLIP_LEVELS - 1}u)].z /
      f32(max(1u, constants.dimensions.x >> min(entry.mip, 5u)));
    let texel = page_world / f32(constants.dimensions.z);
    let gutter = texel * f32(constants.dimensions.w);
    let low = vec2f(f32(entry.world_x), f32(entry.world_y)) * page_world;
    let high = low + vec2f(page_world);
    let can_defer = constants.control.w != 0u && entry.mip == 0u && (entry.flags & 2u) == 0u &&
      spatial_coverage[1] != 0u && spatial_coverage[2] == 0u && cache_depth[0].w == 1.0;
    var reference_limit = 1e20;
    if can_defer {
      let receiver = vsm_decode_ordered_depth(spatial_coverage[1]);
      let depth_margin = (abs(cache_depth[0].x) + abs(cache_depth[0].y) + abs(receiver) + 1.0) * 0.00006;
      let offset = select(6.0, 1.0, constants.control.w == 1u);
      // vsm_sampling.ts clamps receiver-plane slope per axis to [-8, 8] (L1 <= 16 texels/texel);
      // 64.0 keeps a 4x conservative guard while avoiding the stale 10002.0 slope blow-up.
      let maximum_slope = 64.0;
      reference_limit = receiver + offset * maximum_slope * texel + depth_margin;
      if debt != 0u && !(vsm_decode_ordered_depth(debt) > reference_limit) {
        static_dirty = true;
      }
    } else if debt != 0u {
      static_dirty = true;
    }
    for (var index = 0u; index < count && !static_dirty; index++) {
      let damage = damages.records[index];
      let old_overlap = (damage.caster_enabled.x & 1u) != 0u && overlaps(damage.old_xy, low - vec2f(gutter), high + vec2f(gutter));
      let new_overlap = (damage.caster_enabled.y & 1u) != 0u && overlaps(damage.new_xy, low - vec2f(gutter), high + vec2f(gutter));
      if old_overlap || new_overlap {
        let is_static_damage = ((damage.caster_enabled.x | damage.caster_enabled.y) & VSM_CASTER_DAMAGE_STATIC_BIT) != 0u;
        var triggers_dirty = !can_defer;
        if can_defer {
          if old_overlap {
            let old_minimum = bitcast<f32>(damage.caster_enabled.z);
            if !(old_minimum > reference_limit) {
              triggers_dirty = true;
            } else {
              debt = min(select(0xffffffffu, debt, debt != 0u), vsm_ordered_depth(old_minimum));
            }
          }
          if new_overlap && !triggers_dirty {
            let new_minimum = bitcast<f32>(damage.caster_enabled.w);
            if !(new_minimum > reference_limit) {
              triggers_dirty = true;
            } else {
              debt = min(select(0xffffffffu, debt, debt != 0u), vsm_ordered_depth(new_minimum));
            }
          }
        }
        if triggers_dirty {
          if is_static_damage {
            static_dirty = true;
            break;
          } else {
            dynamic_dirty = true;
          }
        }
      }
    }
    if !static_dirty && !dynamic_dirty && debt != entry.deferred_caster_depth {
      pages[slot_meta.virtual_page].deferred_caster_depth = debt;
    }
  }
  let separate_mode = (constants.identity.z & 1u) != 0u;
  let already_static_dirty = (entry.flags & 2u) != 0u && (entry.flags & VSM_PAGE_DYNAMIC_ONLY) == 0u;
  if (dynamic_dirty && (!separate_mode || (entry.flags & VSM_PAGE_STATIC_CACHED) == 0u || already_static_dirty)) {
    static_dirty = true;
  }
  let dirty = static_dirty || dynamic_dirty;
  if (dirty) {
    if ((slot_meta.flags & 2u) == 0u) {
      metas[id.x].dirty_since = constants.control.z;
    }
    let dirty_offset = 4u + (arrayLength(&pages) + 31u) / 32u;
    atomicOr(&descriptor_mutations[dirty_offset + id.x / 32u], 1u << (id.x % 32u));
    vsm_mark_descriptor(slot_meta.virtual_page);
    if (static_dirty) {
      pages[slot_meta.virtual_page].flags = (entry.flags | 2u) & ~(4u | VSM_PAGE_DYNAMIC_ONLY | VSM_PAGE_STATIC_CACHED);
      metas[id.x].flags = (slot_meta.flags | 2u) & ~(4u | VSM_PAGE_DYNAMIC_ONLY | VSM_PAGE_STATIC_CACHED);
    } else {
      pages[slot_meta.virtual_page].flags = (entry.flags | 2u | VSM_PAGE_DYNAMIC_ONLY) & ~4u;
      metas[id.x].flags = (slot_meta.flags | 2u | VSM_PAGE_DYNAMIC_ONLY) & ~4u;
    }
    if (global_depth_invalid) {
      pages[slot_meta.virtual_page].reserved_0 = 0u;
      metas[id.x].reserved_0 = 0u;
    }
    pages[slot_meta.virtual_page].deferred_caster_depth = 0u;
    atomicStore(&content[1], 1u);
    atomicAdd(&damages.dirty_slots, 1u);
  }
}
`;
