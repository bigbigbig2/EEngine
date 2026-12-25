import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";
import { VSM_RASTER_COMPLETION_WGSL } from "../../gpu/GpuVsmGeometryAbi.js";
import { VSM_PAGE_WORK_WGSL } from "../../gpu/GpuVsmAdmissionAbi.js";
import { VSM_PAGE_FLAG_DYNAMIC_ONLY, VSM_PAGE_FLAG_STATIC_CACHED } from "./vsm_foliage_wpo.js";

/** One dirty page writer after real raster completion. Empty pages publish the
 * clear result; incomplete Geometry/caster/native partitions never publish. */
export const VSM_PAGE_COMMIT_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
${VSM_RASTER_COMPLETION_WGSL}
struct Constants {
  generation: u32,
  projection_epoch: u32,
  content_namespace: u32,
  atlas_axis: u32, // low 16 bits = atlas_axis, bit 16 = separateStaticDynamic active
};
${VSM_PAGE_WORK_WGSL}
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read> raster: VsmRasterStatus;
@group(0) @binding(2) var<storage, read_write> pages: array<VsmPageEntry>;
@group(0) @binding(3) var<storage, read_write> metas: array<VsmMetaEntry>;
@group(0) @binding(5) var<storage, read_write> content: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read> allocation: VsmAllocation;

@group(0) @binding(7) var<storage, read_write> descriptor_mutations: array<atomic<u32>>;
fn vsm_mark_descriptor(page: u32) {
  atomicOr(&descriptor_mutations[4u + page / 32u], 1u << (page % 32u));
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if raster.failure != 0u || raster.generation != constants.generation ||
      raster.completed_chunks != raster.expected_chunks || raster.dirty_count != allocation.written ||
      raster.source_generation == 0u || allocation.overflow != 0u ||
      allocation.generation != constants.generation || allocation.written > arrayLength(&allocation.records) ||
      id.x >= allocation.written { return; }
  let work = allocation.records[id.x];
  if (work.virtual_page >= arrayLength(&pages) || work.slot >= arrayLength(&metas)) {
    return;
  }
  var entry = pages[work.virtual_page];
  var slot_meta = metas[work.slot];
  let atlas_axis = constants.atlas_axis & 0xffffu;
  let separated = (constants.atlas_axis & 0x10000u) != 0u;
  let unified = (work.flags & VSM_WORK_FULL_UNIFIED) != 0u;
  let static_cached_bit = select(0u, ${VSM_PAGE_FLAG_STATIC_CACHED}u, separated && !unified);
  if ((work.flags & 11u) != 11u || (entry.flags & 11u) != 11u || entry.generation != constants.generation ||
      !vsm_key_matches(entry, work.world, vec4u(constants.projection_epoch, constants.content_namespace, 0u, 0u)) ||
      entry.slot_y * atlas_axis + entry.slot_x != work.slot ||
      slot_meta.virtual_page != work.virtual_page || slot_meta.generation != constants.generation ||
      (slot_meta.flags & 11u) != 11u || slot_meta.owner != work.slot || slot_meta.mip != entry.mip ||
      work.generation != constants.generation || entry.reserved_0 == 0xffffffffu) {
    return;
  }
  let work_comp_p1 = work.flags >> 16u;
  let entry_comp_p1 = entry.fallback_mip >> 16u;
  if (separated) {
    if (unified) {
      if (work_comp_p1 != 0u || entry_comp_p1 != 0u ||
          (work.flags & ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u) != 0u) { return; }
    } else {
      // Paired work is eligible only inside the producer's real mask domain.
      if (id.x >= 1024u || work_comp_p1 == 0u || work_comp_p1 != entry_comp_p1) { return; }
      let cs = work_comp_p1 - 1u;
      if (cs >= arrayLength(&metas) || cs == work.slot) { return; }
      let cm = metas[cs];
      if (cm.owner != cs || cm.virtual_page != work.virtual_page || cm.mip != entry.mip ||
          cm.generation != constants.generation || (cm.flags & 137u) != 137u) { return; }
    }
  }
  entry.reserved_0++;
  entry.deferred_caster_depth = 0u;
  // R2.08 sparse dynamic overlay: retain composite_slot ONLY when separated mode is active AND
  // >= 1 dynamic triangle touched this page; pure-static & vacated pages immediately free
  // composite_slot and revert descriptors back to the immutable static slot (zero old imprints).
  let has_dyn_overlay =
    separated && !unified &&
    id.x < 1024u &&
    (raster.dynamic_page_mask[id.x >> 5u] & (1u << (id.x & 31u))) != 0u;
  if (!has_dyn_overlay) {
    let old_comp_p1 = entry.fallback_mip >> 16u;
    if (old_comp_p1 != 0u) {
      let old_comp = old_comp_p1 - 1u;
      if (old_comp < arrayLength(&metas) && old_comp != work.slot &&
          metas[old_comp].owner == old_comp && metas[old_comp].virtual_page == work.virtual_page) {
        metas[old_comp].flags = 0u;
      }
    }
    entry.fallback_mip = entry.fallback_mip & 0xffffu;
  }
  entry.flags = (entry.flags & ~(6u | ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u | ${VSM_PAGE_FLAG_STATIC_CACHED}u)) | static_cached_bit;
  slot_meta.flags = (slot_meta.flags & ~(6u | ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u | ${VSM_PAGE_FLAG_STATIC_CACHED}u)) | static_cached_bit;
  slot_meta.reserved_0 = entry.reserved_0;
  slot_meta.dirty_since = 0u;
  let dirty_offset = 4u + (arrayLength(&pages) + 31u) / 32u;
  atomicAnd(&descriptor_mutations[dirty_offset + work.slot / 32u], ~(1u << (work.slot % 32u)));
  pages[work.virtual_page] = entry;
  vsm_mark_descriptor(work.virtual_page);
  metas[work.slot] = slot_meta;
  atomicStore(&content[1], 1u);
}
`;
