import { VSM_MAX_CLIP_LEVELS } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";

export const VSM_INVALIDATION_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
struct Constants {
  light_view: mat4x4f,
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  dimensions: vec4u,
  control: vec4u,
  parameters: vec4f,
  depth_range: vec4f,
  identity: vec4u,
};
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read_write> pages: array<VsmPageEntry>;
@group(0) @binding(2) var<storage, read_write> metas: array<VsmMetaEntry>;
@group(0) @binding(3) var<storage, read_write> content: array<atomic<u32>>;

@group(0) @binding(4) var<storage, read_write> descriptor_mutations: array<atomic<u32>>;
fn vsm_mark_descriptor(page: u32) {
  atomicOr(&descriptor_mutations[4u + page / 32u], 1u << (page % 32u));
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&metas)) {
    return;
  }
  let owner = metas[id.x];
  if ((owner.flags & 9u) != 9u || owner.owner != id.x || owner.virtual_page >= arrayLength(&pages)) { return; }
  let page = owner.virtual_page;
  var entry = pages[page];
  if (entry.slot_y * constants.dimensions.y + entry.slot_x != id.x) { return; }
  if ((entry.flags & VSM_PAGE_ALLOCATED) == 0u) {
    return;
  }
  let coordinate = vsm_page_entry_coordinates(page, constants.dimensions.x);
  let world = vec2i(entry.world_x, entry.world_y);
  let minimum = vsm_window_minimum(constants.clips[coordinate.x], coordinate.y, constants.dimensions.x);
  let local = world - minimum;
  let outside = any(local < vec2i(0)) || any(local >= vsm_window_size(constants.clips[coordinate.x], coordinate.y, constants.dimensions.x));
  let stale = entry.generation != constants.control.x || !vsm_key_matches(entry, world, constants.identity);
  if (constants.control.y != 0u || outside || stale) {
    let slot = entry.slot_y * constants.dimensions.y + entry.slot_x;
    // Only the reverse mapping owner may release a physical slot.
    if (slot < arrayLength(&metas)) {
      var slot_meta = metas[slot];
      if (slot_meta.virtual_page == page && slot_meta.generation == entry.generation) {
        slot_meta.flags = 0u;
        metas[slot] = slot_meta;
      }
    }
    entry.flags = 0u;
    entry.deferred_caster_depth = 0u;
    pages[page] = entry;
    let dirty_offset = 4u + (arrayLength(&pages) + 31u) / 32u;
    atomicAnd(&descriptor_mutations[dirty_offset + id.x / 32u], ~(1u << (id.x % 32u)));
    vsm_mark_descriptor(page);
    atomicStore(&content[1u], 1u);
  }
}
`;
