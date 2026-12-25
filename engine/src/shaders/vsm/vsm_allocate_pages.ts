import { VSM_PAGE_WORK_WGSL, VSM_RESIDENCY_INDIRECT } from "../../gpu/GpuVsmAdmissionAbi.js";
import { VSM_RASTER_COMPLETION_WGSL } from "../../gpu/GpuVsmGeometryAbi.js";
import { VSM_BORDER, VSM_MAX_CLIP_LEVELS, VSM_PAGE_SIZE } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";

/** Adapt Timberdoodle find_free_pages/allocate_pages free-first, unvisited-next
 * queues to ordered 32-bit records and unique writers. Local policies add
 * coarse partitions, cold ordering, admission and complete dirty-page budgets.
 * No split 64-bit atomics, cross-workgroup locks or retries. */
export const VSM_ALLOCATE_PAGES_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
struct Constants {
  control: vec4u, // generation, request capacity, slots, clips
  dimensions: vec4u, // pages, atlas axis, entries, submitted frame serial
  identity: vec4u, // projection epoch, namespace, coarse reserved slots, dirty page budget
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  budget: vec4u, // max_triangle_incidences (0=unbounded), default_slot_tris, active_sun_slots, separated-bit31 | actual SW/mask pair capacity
};
struct Request {
  virtual_page: u32,
  slot: u32,
  world: vec2i,
};
struct Requests {
  fine_count: u32,
  written: u32,
  overflow: u32,
  generation: u32,
  records: array<Request>,
};
${VSM_PAGE_WORK_WGSL}
${VSM_RASTER_COMPLETION_WGSL}
struct Candidates {
  coarse_count: u32,
  fine_count: u32,
  reserved: vec2u,
  indices: array<u32>,
};
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read> requested: array<u32>;
@group(0) @binding(2) var<storage, read> missing: array<Request>;
@group(0) @binding(3) var<storage, read_write> requests: Requests;
@group(0) @binding(4) var<storage, read_write> pages: array<VsmPageEntry>;
@group(0) @binding(5) var<storage, read_write> metas: array<VsmMetaEntry>;
@group(0) @binding(6) var<storage, read_write> allocation: VsmAllocation;
@group(0) @binding(7) var<storage, read_write> candidates: Candidates;
@group(0) @binding(8) var<storage, read_write> telemetry: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> content: array<atomic<u32>>;
@group(0) @binding(10) var<storage, read_write> scan: array<vec4u>;
@group(0) @binding(12) var<storage, read_write> indirect: array<u32>;
@group(0) @binding(13) var<storage, read> raster_status: VsmRasterStatus;
var<workgroup> prefix: array<vec4u, 64>;
var<workgroup> prefix_extra: array<vec2u, 64>;
var<workgroup> oldest_slot: u32;
var<workgroup> kept_work_count: u32;
var<workgroup> nonretained_pair_count: atomic<u32>;

fn scan_lanes(lane: u32, value: vec4u) -> vec4u {
  prefix[lane] = value;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride *= 2u) {
    var prior = vec4u(0u);
    if (lane >= stride) {
      prior = prefix[lane - stride];
    }
    workgroupBarrier();
    prefix[lane] += prior;
    workgroupBarrier();
  }
  return prefix[lane] - value;
}
fn scan_lanes_extra(lane: u32, value: vec2u) -> vec2u {
  prefix_extra[lane] = value;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride *= 2u) {
    var prior = vec2u(0u);
    if (lane >= stride) {
      prior = prefix_extra[lane - stride];
    }
    workgroupBarrier();
    prefix_extra[lane] += prior;
    workgroupBarrier();
  }
  return prefix_extra[lane] - value;
}
fn is_requested(page: u32) -> bool {
  return page < constants.dimensions.z && (requested[page / 32u] & (1u << (page % 32u))) != 0u;
}
@group(0) @binding(11) var<storage, read_write> descriptor_mutations: array<atomic<u32>>;
fn dirty_word_offset() -> u32 { return 4u + (constants.dimensions.z + 31u) / 32u; }
fn mark_dirty_slot(slot: u32) {
  atomicOr(&descriptor_mutations[dirty_word_offset() + slot / 32u], 1u << (slot % 32u));
}
fn vsm_mark_descriptor(page: u32) {
  atomicOr(&descriptor_mutations[4u + page / 32u], 1u << (page % 32u));
}
@compute @workgroup_size(64)
fn touch(@builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  var missing_count = vec4u(0u);
  if (id.x < requests.written) {
    let request = requests.records[id.x];
    let entry = pages[request.virtual_page];
    let slot = entry.slot_y * constants.dimensions.y + entry.slot_x;
    let mapped = (entry.flags & 9u) == 9u && slot < constants.control.z;
    if (mapped && metas[slot].virtual_page == request.virtual_page &&
        (metas[slot].flags & 9u) == 9u && metas[slot].generation == constants.control.x &&
        metas[slot].owner == slot && metas[slot].mip == entry.mip &&
        vsm_key_matches(entry, request.world, constants.identity) && entry.generation == constants.control.x) {
      requests.records[id.x].slot = slot;
      metas[slot].last_visited = constants.dimensions.w;
      atomicAdd(&telemetry[2], 1u);
    } else {
      requests.records[id.x].slot = VSM_INVALID_SLOT;
      if (mapped && metas[slot].virtual_page == request.virtual_page) {
        metas[slot].flags = 0u;
        atomicStore(&content[1], 1u);
      }
      pages[request.virtual_page].flags = 0u;
      pages[request.virtual_page].deferred_caster_depth = 0u;
      vsm_mark_descriptor(request.virtual_page);
    }
    if (requests.records[id.x].slot == VSM_INVALID_SLOT) {
      let coarse = id.x < requests.written - requests.fine_count;
      missing_count = select(vec4u(0u, 1u, 0u, 0u), vec4u(1u, 0u, 0u, 0u), coarse);
    }
  }
  let words = (constants.dimensions.z + 31u) / 32u;
  let groups = (words + 63u) / 64u;
  let offset = words + groups * 2u + 1u;
  let base = scan_lanes(lane, missing_count);
  if (id.x < requests.written) { scan[offset + id.x] = base; }
  if (lane == 63u) { scan[offset + constants.control.y + group.x] = base + missing_count; }
}

fn slot_class(slot: u32) -> u32 {
  let slot_meta = metas[slot];
  let coarse = slot < constants.identity.z;
  if ((slot_meta.flags & 9u) != 9u) {
    return select(2u, 0u, coarse);
  }
  // Prior-frame in-flight bits are not live protection: previous commands are
  // queue-ordered before this allocation, and this frame has not published work
  // yet. Failed old work must not displace the current quality admission.
  if (slot_meta.last_visited != constants.dimensions.w && !is_requested(slot_meta.virtual_page)) {
    return select(3u, 1u, coarse);
  }
  return 4u;
}
@compute @workgroup_size(64)
fn collect_slots(@builtin(local_invocation_index) lane: u32) {
  let span = (constants.control.z + 63u) / 64u;
  let begin = lane * span;
  let end = min(begin + span, constants.control.z);
  var counts = vec4u(0u);
  var cold_counts = vec4u(0u);
  for (var slot = begin; slot < end; slot++) {
    let category = slot_class(slot);
    if (category < 4u) {
      counts[category]++;
      if (constants.dimensions.w - metas[slot].last_visited > 8u) {
        cold_counts[category]++;
      }
    }
  }
  let base = scan_lanes(lane, counts);
  // Synchronize every reader before the second scan reuses prefix storage.
  let total = workgroupUniformLoad(&prefix[63]);
  // Reclaim genuinely cold slots before pages that only disappeared at a TAA
  // boundary. All current requests remain protected; recent candidates still
  // participate when capacity requires them. No historical-demand pinning.
  var cold_base = scan_lanes(lane, cold_counts);
  let cold_total = prefix[63];
  var warm_base = base - cold_base + cold_total;
  if (lane == 63u) {
    candidates.coarse_count = total.x + total.y;
    candidates.fine_count = total.z + total.w;
  }
  for (var slot = begin; slot < end; slot++) {
    let category = slot_class(slot);
    if (category >= 4u) {
      continue;
    }
    let cold = constants.dimensions.w - metas[slot].last_visited > 8u;
    var index = select(warm_base[category], cold_base[category], cold);
    if (category == 1u) {
      index += total.x;
    }
    if (category >= 2u) {
      index += constants.control.z;
      if (category == 3u) {
        index += total.z;
      }
    }
    candidates.indices[index] = slot;
    if (cold) {
      cold_base[category]++;
    } else {
      warm_base[category]++;
    }
  }
}
@compute @workgroup_size(64)
fn allocate(@builtin(global_invocation_id) id: vec3u) {
  let words = (constants.dimensions.z + 31u) / 32u;
  let groups = (words + 63u) / 64u;
  let totals = scan[words + groups * 2u];
  if (id.x >= totals.x + totals.y) {
    return;
  }
  let coarse = id.x < totals.x;
  let ordinal = select(id.x - totals.x, id.x, coarse);
  let count = select(candidates.fine_count, candidates.coarse_count, coarse);
  if (ordinal >= count) {
    atomicAdd(&telemetry[0], 1u);
    if (coarse) {
      atomicAdd(&telemetry[3], 1u);
    }
    return;
  }
  let request = missing[id.x];
  let slot = candidates.indices[select(constants.control.z + ordinal, ordinal, coarse)];
  let old_meta = metas[slot];
  if ((old_meta.flags & 9u) == 9u && old_meta.virtual_page < constants.dimensions.z) {
    let old_entry = pages[old_meta.virtual_page];
    if (old_entry.slot_y * constants.dimensions.y + old_entry.slot_x == slot) {
      let old_comp_p1 = old_entry.fallback_mip >> 16u;
      if (old_comp_p1 != 0u) {
        let old_comp = old_comp_p1 - 1u;
        if (old_comp >= constants.control.z && old_comp < constants.budget.z &&
            metas[old_comp].virtual_page == old_meta.virtual_page) {
          metas[old_comp].flags = 0u;
        }
      }
      pages[old_meta.virtual_page].flags = 0u;
      pages[old_meta.virtual_page].fallback_mip = 5u;
      pages[old_meta.virtual_page].deferred_caster_depth = 0u;
      vsm_mark_descriptor(old_meta.virtual_page);
      atomicAdd(&telemetry[1], 1u);
    }
  }
  let coordinate = vsm_page_entry_coordinates(request.virtual_page, constants.dimensions.x);
  let flags = 11u | select(0u, 16u, coarse);
  vsm_mark_descriptor(request.virtual_page);
  pages[request.virtual_page] = VsmPageEntry(slot % constants.dimensions.y,
    slot / constants.dimensions.y, coordinate.y, flags, constants.control.x,
    5u, 0u, constants.identity.x, request.world.x, request.world.y, constants.identity.y, 0u);
  mark_dirty_slot(slot);
  metas[slot] = VsmMetaEntry(request.virtual_page, coordinate.y, constants.dimensions.w,
    flags, constants.control.x, slot, 0u, constants.dimensions.w);
  atomicStore(&content[1], 1u);
}
// Pair ownership is exact and independent of request membership: a clean
// non-kept page is still sampled through coarse fallback / adjacent taps.
fn live_comp_backlink(cs: u32) -> bool {
  let cm = metas[cs];
  if ((cm.flags & 137u) != 137u || cm.generation != constants.control.x ||
      cm.owner != cs || cm.virtual_page >= constants.dimensions.z) {
    return false;
  }
  let entry = pages[cm.virtual_page];
  return vsm_page_is_current(entry, constants.control.x) &&
    entry.mip == cm.mip && (entry.fallback_mip >> 16u) == cs + 1u;
}
fn clear_comp_backlink(cs: u32) {
  let cm = metas[cs];
  if (cm.virtual_page < constants.dimensions.z &&
      (pages[cm.virtual_page].fallback_mip >> 16u) == cs + 1u) {
    pages[cm.virtual_page].fallback_mip &= 0xffffu;
    vsm_mark_descriptor(cm.virtual_page);
  }
  metas[cs].flags = 0u;
}
fn detach_work_comp(i: u32, comp_base: u32, comp_end: u32) {
  let work = allocation.records[i];
  let old_p1 = pages[work.virtual_page].fallback_mip >> 16u;
  if (old_p1 != 0u) {
    let cs = old_p1 - 1u;
    if (cs >= comp_base && cs < comp_end && metas[cs].virtual_page == work.virtual_page &&
        metas[cs].owner == cs) {
      clear_comp_backlink(cs);
    }
    pages[work.virtual_page].fallback_mip &= 0xffffu;
    vsm_mark_descriptor(work.virtual_page);
  }
  allocation.records[i].flags &= 0xffffu;
}
fn publish_full_unified(i: u32) {
  let work = allocation.records[i];
  // Rebuild both caster layers in the original slot. No partial cache can
  // survive this path; future dynamic damage must request full rebuild.
  allocation.records[i].flags = (work.flags & ~96u) | VSM_WORK_FULL_UNIFIED;
  pages[work.virtual_page].flags &= ~96u;
  metas[work.slot].flags &= ~96u;
  vsm_mark_descriptor(work.virtual_page);
}
fn qualify_full_unified(i: u32, comp_base: u32, comp_end: u32) {
  detach_work_comp(i, comp_base, comp_end);
  publish_full_unified(i);
}
fn publish_comp_pair(i: u32, cs: u32) {
  let work = allocation.records[i];
  let vp = work.virtual_page;
  metas[cs] = VsmMetaEntry(vp, pages[vp].mip, constants.dimensions.w,
    137u, constants.control.x, cs, 0u, 0u);
  pages[vp].fallback_mip = (pages[vp].fallback_mip & 0xffffu) | ((cs + 1u) << 16u);
  allocation.records[i].flags = (work.flags & 0xffffu) | ((cs + 1u) << 16u);
}
// M3 6-tier dirty scheduling (2026-12-11, fixes s-redwall-gate@f15 24.87% coarse fallback):
//   In scenes with large moving casters (e.g. gi-lab 4.16x4.16 m skylight shutter + movingBox with
//   clipExtentScale = 0.25 -> baseExtent = 1.0 m), caster motion re-dirties ~375 requested fine pages
//   every frame (> dirtyPageBudget = 256). Placing re-dirtied already-committed (reserved_0 > 0) near
//   pages ahead of newly uncovered never-committed (reserved_0 == 0) camera-whip pages starved newly
//   whipped Clip 4..5 pages for the entire sweep, and ascending-slot scanning starved high-slot dynamic
//   pages across frames.
//   Tiers:
//     0: coarse mip-5 pages
//     1: requested & never-yet-committed (reserved_0 == 0) fine pages -> 0-frame commit on camera whips
//     2: requested & aged (dirty_since < frameSerial, >= 1 frame old) OR ultra-near (clip <= 2) fine pages
//        -> strict <= 1-frame refresh bound across all dynamic caster slots without ascending-slot starvation
//     3: requested & same-frame re-dirtied fine pages
//     4: !is_requested off-screen dirty backlog (served after all requested tiers + 1-slot oldest fairness)
//     5: separated-mode WPO dynamic-only pages
fn dirty_tier(slot: u32) -> u32 {
  let slot_meta = metas[slot];
  if (slot_meta.virtual_page >= constants.dimensions.z) {
    return 6u;
  }
  let entry = pages[slot_meta.virtual_page];
  let is_dirty = (entry.flags & 11u) == 11u && entry.generation == constants.control.x &&
    entry.projection_epoch == constants.identity.x && entry.content_namespace == constants.identity.y &&
    entry.slot_y * constants.dimensions.y + entry.slot_x == slot && slot_meta.generation == constants.control.x &&
    (slot_meta.flags & 11u) == 11u && slot_meta.owner == slot && slot_meta.mip == entry.mip;
  if (!is_dirty) {
    return 6u;
  }
  if (slot < constants.identity.z) {
    return 0u;
  }
  let has_extra_dyn_budget = (constants.identity.w >> 16u) != 0u;
  if ((entry.flags & 32u) != 0u && has_extra_dyn_budget) {
    return 5u;
  }
  if (is_requested(slot_meta.virtual_page)) {
    let coord = vsm_page_entry_coordinates(slot_meta.virtual_page, constants.dimensions.x);
    if ((constants.control.w & 0x80000000u) != 0u) {
      return select(4u, 1u, coord.x <= 3u);
    }
    if (entry.reserved_0 == 0u) {
      return 1u;
    }
    let aged = slot_meta.dirty_since != 0u && slot_meta.dirty_since < constants.dimensions.w;
    if (aged || coord.x <= 2u) {
      return 2u;
    }
    return 3u;
  }
  if ((entry.flags & 32u) != 0u) {
    return 5u;
  }
  return 4u;
}
@compute @workgroup_size(64)
fn publish_dirty(@builtin(local_invocation_index) lane: u32) {
  let words = (constants.control.z + 31u) / 32u;
  let span = (words + 63u) / 64u;
  let begin = lane * span;
  let end = min(begin + span, words);

  // One oldest dirty page is guaranteed service independently of current
  // demand. Continuous re-invalidation of low slots cannot starve the backlog.
  // dirty_since is dirty-since frame serial, set on the clean -> dirty edge.
  var oldest = vec2u(0xffffffffu);
  for (var word = begin; word < end; word++) {
    var dirty_bits = atomicLoad(&descriptor_mutations[dirty_word_offset() + word]);
    while (dirty_bits != 0u) {
      let bit = firstTrailingBit(dirty_bits);
      dirty_bits &= dirty_bits - 1u;
      let slot = word * 32u + bit;
      if (slot >= constants.control.z) { continue; }

      if (dirty_tier(slot) >= 6u) {
        continue;
      }
      let age = metas[slot].dirty_since;
      if (age < oldest.x || (age == oldest.x && slot < oldest.y)) {
        oldest = vec2u(age, slot);
      }
    }
  }
  prefix[lane] = vec4u(oldest, 0u, 0u);
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride /= 2u) {
    if (lane < stride) {
      let other = prefix[lane + stride].xy;
      let current = prefix[lane].xy;
      if (other.x < current.x || (other.x == current.x && other.y < current.y)) {
        prefix[lane] = vec4u(other, 0u, 0u);
      }
    }
    workgroupBarrier();
  }
  if (lane == 0u) {
    oldest_slot = prefix[0].y;
  }
  let oldest_selected = workgroupUniformLoad(&oldest_slot);
  let reserved = select(0u, 1u, oldest_selected != 0xffffffffu);

  var counts03 = vec4u(0u);
  var counts45 = vec2u(0u);
  var lane_aged = 0u;
  var lane_max_age = 0u;
  for (var word = begin; word < end; word++) {
    var dirty_bits = atomicLoad(&descriptor_mutations[dirty_word_offset() + word]);
    while (dirty_bits != 0u) {
      let bit = firstTrailingBit(dirty_bits);
      dirty_bits &= dirty_bits - 1u;
      let slot = word * 32u + bit;
      if (slot >= constants.control.z) { continue; }

      let tier = dirty_tier(slot);
      if (tier < 6u) {
        let since = metas[slot].dirty_since;
        if (since != 0u && since < constants.dimensions.w) {
          lane_aged++;
          lane_max_age = max(lane_max_age, constants.dimensions.w - since);
        }
        if (slot != oldest_selected) {
          if (tier < 4u) {
            counts03[tier]++;
          } else if (tier == 4u) {
            counts45.x++;
          } else {
            counts45.y++;
          }
        }
      }
    }
  }

  let base03 = scan_lanes(lane, counts03);
  let total03 = workgroupUniformLoad(&prefix[63]);
  let base45 = scan_lanes_extra(lane, counts45);
  let total45 = workgroupUniformLoad(&prefix_extra[63]);
  // Reduce aged count (sum) and max age across all 64 lanes into prefix[0].xy.
  prefix[lane] = vec4u(lane_aged, lane_max_age, 0u, 0u);
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride /= 2u) {
    if (lane < stride) {
      let other = prefix[lane + stride].xy;
      let cur = prefix[lane].xy;
      prefix[lane] = vec4u(cur.x + other.x, max(cur.y, other.y), 0u, 0u);
    }
    workgroupBarrier();
  }
  let total_aged = prefix[0].x;
  let max_dirty_age = prefix[0].y;
  let total_dirty = total03.x + total03.y + total03.z + total03.w + total45.x + total45.y + reserved;

  // Low 16 bits = static-dirty cap; high 16 bits (when nonzero) = total cap in
  // separated static/dynamic mode so dynamic-only pages never starve while
  // static-dirty pages strictly obey dirtyPageBudget.
  let packed_budget = constants.identity.w;
  let packed_total = packed_budget >> 16u;
  let raw_static = select(packed_budget, packed_budget & 0xffffu, packed_total != 0u);
  let base_static_budget = min(select(raw_static, constants.control.z, raw_static == 0u), constants.control.z);
  let total_budget = min(select(base_static_budget, max(base_static_budget, packed_total), packed_total != 0u), constants.control.z);
  let static_budget = base_static_budget;
  let oldest_is_dynamic = oldest_selected != 0xffffffffu && dirty_tier(oldest_selected) == 5u;
  // Only exempt oldest_selected from static_budget when a strictly larger dynamic total_budget exists;
  // otherwise reserved + static_rem could reach total_budget + 1 and overflow settings.chunk.z.
  let static_reserved = select(reserved, 0u, oldest_is_dynamic && total_budget > static_budget);
  let static_rem = static_budget - min(static_budget, static_reserved);
  let coarse_cap = select(static_rem, max(1u, (static_rem + 1u) / 2u), total03.y > 0u && static_rem > 1u);
  let take0_initial = min(total03.x, coarse_cap);
  let rem1 = static_rem - take0_initial;
  let take1 = min(total03.y, rem1);
  let take0 = take0_initial + min(total03.x - take0_initial, rem1 - take1);
  let rem2 = static_rem - take0 - take1;
  let take2 = min(total03.z, rem2);
  let rem3 = rem2 - take2;
  let take3 = min(total03.w, rem3);
  let rem4 = rem3 - take3;
  let take4 = min(total45.x, rem4);
  let total_used = reserved + take0 + take1 + take2 + take3 + take4;
  let take5 = min(total45.y, total_budget - min(total_budget, total_used));
  let total_selected = total_used + take5;

  if (lane == 63u) {
    allocation.attempted = total_dirty;
    allocation.written = total_selected;
    allocation.overflow = 0u;
    allocation.generation = constants.control.x;
    indirect[${VSM_RESIDENCY_INDIRECT.dirtyCommit / 4}] = (total_selected + 63u) / 64u;
    indirect[${VSM_RESIDENCY_INDIRECT.dirtyCommit / 4 + 1}] = 1u;
    indirect[${VSM_RESIDENCY_INDIRECT.dirtyCommit / 4 + 2}] = 1u;
    atomicStore(&telemetry[7], total_dirty - total_selected);
  }

  let lim0 = reserved + take0;
  let lim1 = lim0 + take1;
  let lim2 = lim1 + take2;
  let lim3 = lim2 + take3;
  let lim4 = lim3 + take4;
  var at0 = reserved + base03.x;
  var at1 = lim0 + base03.y;
  var at2 = lim1 + base03.z;
  var at3 = lim2 + base03.w;
  var at4 = lim3 + base45.x;
  var at5 = lim4 + base45.y;

  for (var word = begin; word < end; word++) {
    var dirty_bits = atomicLoad(&descriptor_mutations[dirty_word_offset() + word]);
    while (dirty_bits != 0u) {
      let bit = firstTrailingBit(dirty_bits);
      dirty_bits &= dirty_bits - 1u;
      let slot = word * 32u + bit;
      if (slot >= constants.control.z) { continue; }

      let tier = dirty_tier(slot);
      let slot_meta = metas[slot];
      if (tier >= 6u) {
        atomicAnd(&descriptor_mutations[dirty_word_offset() + slot / 32u], ~(1u << (slot % 32u)));
        if ((slot_meta.flags & 4u) != 0u) {
          metas[slot].flags = slot_meta.flags & ~4u;
        }
        continue;
      }
      var entry = pages[slot_meta.virtual_page];
      var selected = slot == oldest_selected;
      var at = 0u;
      if (!selected && tier == 0u && at0 < lim0) {
        at = at0;
        at0++;
        selected = true;
      } else if (!selected && tier == 1u && at1 < lim1) {
        at = at1;
        at1++;
        selected = true;
      } else if (!selected && tier == 2u && at2 < lim2) {
        at = at2;
        at2++;
        selected = true;
      } else if (!selected && tier == 3u && at3 < lim3) {
        at = at3;
        at3++;
        selected = true;
      } else if (!selected && tier == 4u && at4 < lim4) {
        at = at4;
        at4++;
        selected = true;
      } else if (!selected && tier == 5u && at5 < total_selected) {
        at = at5;
        at5++;
        selected = true;
      }
      if (slot_meta.dirty_since == 0u) {
        metas[slot].dirty_since = constants.dimensions.w;
      }

      if (selected) {
        pages[slot_meta.virtual_page].flags = entry.flags | 4u;
        metas[slot].flags = slot_meta.flags | 4u;
        let coordinate = vsm_page_entry_coordinates(slot_meta.virtual_page, constants.dimensions.x);
        let cell = constants.clips[coordinate.x].z / f32(constants.dimensions.x >> coordinate.y);
        let atlas_axis = constants.dimensions.y;
        let origin = vec2u(slot % atlas_axis, slot / atlas_axis) * ${VSM_PAGE_SIZE + VSM_BORDER * 2}u + vec2u(${VSM_BORDER}u);
        allocation.records[at] = VsmPageWork(slot_meta.virtual_page, slot, cell, constants.control.x,
          entry.flags | 4u, origin.x | (origin.y << 16u), vec2i(entry.world_x, entry.world_y));
      } else {
        pages[slot_meta.virtual_page].flags = entry.flags & ~4u;
        metas[slot].flags = slot_meta.flags & ~4u;
        // R2.07: Ensure deferred unwritten dirty pages publish VSM_QUERY_DIRTY (never stale valid).
        vsm_mark_descriptor(slot_meta.virtual_page);
      }
    }
  }

  // Card D4: GPU cluster-page triangle incidence budget (384k bounded / 768k high).
  // Truncates lowest-priority tail of allocation.records in strict 3-tier order while always
  // admitting >= 1 page for forward progress. Zero CPU readback, zero extra passes.
  // The selected records and ownership flags were written by different
  // lanes to storage. Synchronize storage before lane 0 truncates the tail.
  storageBarrier();
  let max_tris = constants.budget.x;
  let separated = (constants.budget.w & 0x80000000u) != 0u;
  if (lane == 0u) {
    var kept = total_selected;
    if (total_selected > 0u) {
      if (max_tris > 0u && total_selected > 1u) {
        let default_tris = max(1u, constants.budget.y);
        var static_avg = default_tris;
        if (raster_status.static_dirty_pages > 0u && raster_status.static_triangles > 0u) {
          static_avg = clamp(raster_status.static_triangles / raster_status.static_dirty_pages, 512u, max_tris);
        } else if (raster_status.dirty_count > 0u && (raster_status.incidences > 0u || raster_status.incidence_high > 0u)) {
          let approx_total = select(raster_status.incidences, 0xffffffffu, raster_status.incidence_high > 0u);
          static_avg = clamp(approx_total / raster_status.dirty_count, 512u, max_tris);
        }
        var dynamic_avg = max(256u, static_avg / 4u);
        if (raster_status.dynamic_only_pages > 0u && raster_status.dynamic_triangles > 0u) {
          dynamic_avg = clamp(raster_status.dynamic_triangles / raster_status.dynamic_only_pages, 256u, max_tris);
        }
        var accum_tris = 0u;
        kept = 0u;
        for (var i = 0u; i < total_selected; i++) {
          let rec = allocation.records[i];
          let is_dyn_only = (rec.flags & 32u) != 0u;
          let is_coarse = (rec.flags & 16u) != 0u;
          let page_tris = select(select(static_avg, static_avg * 2u, is_coarse), dynamic_avg, is_dyn_only);
          if (i > 0u && accum_tris + page_tris > max_tris) {
            break;
          }
          accum_tris += page_tris;
          kept = i + 1u;
        }
        if (kept < total_selected) {
          for (var j = kept; j < total_selected; j++) {
            let drop = allocation.records[j];
            pages[drop.virtual_page].flags = pages[drop.virtual_page].flags & ~4u;
            metas[drop.slot].flags = metas[drop.slot].flags & ~4u;
            // R2.07: Re-mark truncated dirty pages so descriptor publication revokes any stale valid bit.
            vsm_mark_descriptor(drop.virtual_page);
          }
          allocation.written = kept;
          indirect[${VSM_RESIDENCY_INDIRECT.dirtyCommit / 4}] = (kept + 63u) / 64u;
        }
      }

    }
    kept_work_count = kept;
    if (separated) { atomicStore(&nonretained_pair_count, 0u); }
  }
  let comp_base = constants.control.z;
  let comp_end = min(constants.budget.z, arrayLength(&metas));
  let pair_limit = min(constants.budget.w & 0x7fffffffu, 1024u);
  if (separated) {
    // Budget truncation updates storage records and page/meta ownership before
    // any lane qualifies a retained pair. Unified mode has no pair barriers.
    storageBarrier();
    let kept = workgroupUniformLoad(&kept_work_count);
    // Phase 1a is read-only for page/meta ownership. A stale foreign backlink
    // may point at another kept page's valid pair, so do not publish/detach
    // any pair until every lane has finished its qualification reads.
    for (var i = lane; i < kept; i += 64u) {
      let rec = allocation.records[i];
      var resolved = false;
      let vp = rec.virtual_page;
      let existing_p1 = pages[vp].fallback_mip >> 16u;
      if (i < pair_limit && ((rec.flags & 32u) == 0u || (rec.flags & 64u) != 0u)) {
        if (existing_p1 != 0u) {
          let cs = existing_p1 - 1u;
          if (cs >= comp_base && cs < comp_end && metas[cs].virtual_page == vp &&
              live_comp_backlink(cs)) {
            allocation.records[i].flags = (rec.flags & 0xffffu) | (existing_p1 << 16u);
            resolved = true;
          }
        }
      } else if (existing_p1 == 0u) {
        // An already unpaired forced-unified page has no composite ownership
        // to detach. Mark only its own record now; publish its page/base slot
        // after all lanes finish reading reciprocal ownership. This is the
        // steady-state path for work beyond the actual SW capacity.
        allocation.records[i].flags = (rec.flags & 0xffffu & ~96u) | VSM_WORK_FULL_UNIFIED;
        resolved = true;
      }
      if (!resolved) {
        atomicAdd(&nonretained_pair_count, 1u);
      }
    }
    storageBarrier();
    // Phase 1b: each qualified pair has a unique reciprocal owner and each
    // kept record has a unique current virtual page/base slot. Keep the full
    // historical metadata write, now parallel, without any slot stealing.
    for (var i = lane; i < kept; i += 64u) {
      let comp_p1 = allocation.records[i].flags >> 16u;
      if (comp_p1 != 0u) {
        publish_comp_pair(i, comp_p1 - 1u);
      } else if ((allocation.records[i].flags & VSM_WORK_FULL_UNIFIED) != 0u) {
        // Phase 1a proved no old backlink: this writes only the unique
        // virtual page and base slot, disjoint from every retained pair.
        publish_full_unified(i);
      }
    }
    storageBarrier();
    workgroupBarrier();
  }
  if (lane == 0u) {
    let kept = kept_work_count;
    if (separated && atomicLoad(&nonretained_pair_count) != 0u) {
      // Phase 2: only non-retained work needs ownership mutation or a new
      // pair. Detach in the original deterministic record order before the
      // monotone free scan. Foreign/clean sampled owners remain untouched.
      for (var i = 0u; i < kept; i++) {
        let rec = allocation.records[i];
        if ((rec.flags >> 16u) != 0u || (rec.flags & VSM_WORK_FULL_UNIFIED) != 0u) { continue; }
        if (i >= pair_limit || ((rec.flags & 32u) != 0u && (rec.flags & 64u) == 0u)) {
          qualify_full_unified(i, comp_base, comp_end);
        } else {
          detach_work_comp(i, comp_base, comp_end);
        }
      }
      var cursor = comp_base;
      for (var i = 0u; i < kept; i++) {
        let rec = allocation.records[i];
        if ((rec.flags & VSM_WORK_FULL_UNIFIED) != 0u || (rec.flags >> 16u) != 0u) { continue; }
        var available = VSM_INVALID_SLOT;
        while (cursor < comp_end) {
          let cs = cursor;
          cursor++;
          let cm = metas[cs];
          if (cm.virtual_page < constants.dimensions.z) {
            let entry = pages[cm.virtual_page];
            // A retained in-flight pair OR any clean written page is live,
            // even if that page isn't currently requested.
            if (vsm_page_is_current(entry, constants.control.x) &&
                (entry.fallback_mip >> 16u) == cs + 1u &&
                ((entry.flags & 4u) != 0u || ((entry.flags & 6u) == 0u && entry.reserved_0 != 0u))) {
              continue;
            }
          }
          available = cs;
          break;
        }
        if (available != VSM_INVALID_SLOT) {
          clear_comp_backlink(available);
          publish_comp_pair(i, available);
        } else {
          qualify_full_unified(i, comp_base, comp_end);
        }
      }
    }

    // R2.07: Real per-serial debt telemetry (always stamped, even on static 0-dirty frames).
    var continuation = 0u;
    for (var i = 0u; i < kept; i++) {
      let since = metas[allocation.records[i].slot].dirty_since;
      if (since != 0u && since < constants.dimensions.w) {
        continuation++;
      }
    }
    let pending = total_dirty - kept;
    atomicStore(&telemetry[7], pending);
    atomicStore(&telemetry[8], constants.dimensions.w);
    atomicStore(&telemetry[9], total_dirty);
    atomicStore(&telemetry[10], kept);
    atomicStore(&telemetry[11], total_aged);
    atomicStore(&telemetry[12], max_dirty_age);
    atomicStore(&telemetry[13], continuation);
    atomicStore(&telemetry[16], constants.control.x);
    atomicMax(&telemetry[17], total_dirty);
    atomicMax(&telemetry[18], pending);
    atomicMax(&telemetry[19], max_dirty_age);
  }
}
`;
