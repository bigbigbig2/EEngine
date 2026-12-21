/**
 * GPU-driven residency allocator for Local Light VSM:
 *   1. clear_frame: resets per-frame request/dirty/indirect/diagnostic scratch.
 *   2. invalidate_stale_slots: reclaims physical slots from moved lights or static scene changes.
 *   3. touch_and_collect_misses: hits cached slots (0 raster work!), compacts cache misses.
 *   4. collect_free_slots: builds free-first / LRU-ordered physical slot candidate queue.
 *   5. allocate_and_emit_dirty: binds misses to slots, evicts old owners cleanly, emits dirty work
 *      and per-face dirty linked lists, and updates compact 4-byte sampling descriptors.
 *   6. finalize_indirect: populates Clear + Raster indirect draw arguments.
 */
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { LOCAL_VSM_ABI_WGSL } from "../../gpu/GpuLocalVsmAbi.js";

export const LOCAL_VSM_MAX_CASTER_DAMAGES_WGSL = 512;

export const VSM_LOCAL_ALLOCATE_WGSL = /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}
${GPU_INSTANCE_RECORD_WGSL}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,
  viewport_and_lights: vec4u, // width, height, lightCount, faceCount
  atlas_and_frame: vec4u,     // atlasPagesPerAxis, localSlotBase, localSlotCount, frameSerial
  partition_and_flags: vec4u, // atlasDimension, staticSceneVersion, dirtyBudget, flags | (instanceHighWater << 10)
}

struct LocalCasterSnapshot {
  min_flags: vec4f, // xyz = world AABB min, w = bitcast<f32>(flags_key)
  max_rev: vec4f,   // xyz = world AABB max, w = bitcast<f32>(rev_key)
}

struct LocalCasterDamage {
  old_min: vec4f, // xyz = prior world min, w = 1.0 if valid caster else 0.0
  old_max: vec4f, // xyz = prior world max
  new_min: vec4f, // xyz = current world min, w = 1.0 if valid caster else 0.0
  new_max: vec4f, // xyz = current world max
}

struct LocalCasterDamages {
  count: atomic<u32>,
  all_dirty: atomic<u32>,
  reserved0: atomic<u32>,
  reserved1: atomic<u32>,
  records: array<LocalCasterDamage>,
}

const LOCAL_MAX_CASTER_DAMAGES: u32 = ${LOCAL_VSM_MAX_CASTER_DAMAGES_WGSL}u;

struct DirtyPagesBuffer {
  dirty_count: atomic<u32>,
  static_dirty_count: atomic<u32>,
  dynamic_only_count: atomic<u32>,
  overflow_count: atomic<u32>,
  works: array<LocalVsmDirtyWork>,
}

// Reuses draw_items buffer during allocation as transient miss queues & free-slot list:
//   [0] = fine_miss_count (mip 0..2), [1] = free_count, [2] = stale_lru_count,
//   [3] = coarse_miss_count (mip 3), [4] = warm_lru_count (non-coarse only, evictable by mip 3/4),
//   [5] = root_miss_count (mip 4: 2x2 root fallback, <= 512 entries, ALWAYS allocated strictly FIRST!)
//   [8 .. 65536): fine miss records (entry, priority), max 32764 entries
//   [65536 .. 131072): mip-3 coarse miss records
//   [131072 .. 147456): free slot indices
//   [147456 .. 163840): stale LRU slot indices (age > sweep_window)
//   [163840 .. 180224): warm LRU slot indices (age >= 2 && age <= sweep_window, non-coarse only)
//   [196608 .. 198656): mip-4 root miss records (max 1024 entries; guarantees 0 missing pages even on 8 moving lights!)
const SCRATCH_MISS_BASE: u32 = 8u;
const SCRATCH_COARSE_BASE: u32 = 65536u;
const SCRATCH_FREE_BASE: u32 = 131072u;
const SCRATCH_LRU_BASE: u32 = 147456u;
const SCRATCH_WARM_LRU_BASE: u32 = 163840u;
const SCRATCH_ROOT_BASE: u32 = 196608u;

// dirty_face_mask layout:
//   [0]: active_face_count
//   [1..128]: active_face_indices (up to 128)
//   [128..255]: face_dirty_head[face] (0xffffffff = empty, singly-linked list into dirty_pages.works)
//   [256..5759]: per-face bitset (face * 43 + word)
//   [5760..]: per-dirty-work next index in face linked list
const DIRTY_FACE_HEAD_BASE: u32 = 128u;
const DIRTY_FACE_BITSET_BASE: u32 = 256u;
const DIRTY_FACE_NEXT_BASE: u32 = 256u + LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_BITSET_WORDS;

@group(0) @binding(0) var<uniform> constants: LocalVsmConstants;
@group(0) @binding(1) var<storage, read> face_projections: array<LocalVsmFaceProjection>;
@group(0) @binding(2) var<storage, read_write> page_table: array<LocalVsmPageEntry>;
@group(0) @binding(3) var<storage, read_write> sampling_descriptors: array<u32>;
@group(0) @binding(4) var<storage, read_write> meta_table: array<LocalVsmMetaEntry>;
@group(0) @binding(5) var<storage, read_write> requested_bits: array<u32>;
@group(0) @binding(6) var<storage, read_write> priority_table: array<u32>;
@group(0) @binding(7) var<storage, read_write> dirty_pages: DirtyPagesBuffer;
@group(0) @binding(8) var<storage, read_write> dirty_face_mask: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> scratch: array<atomic<u32>>;
@group(0) @binding(10) var<storage, read_write> indirect_args: array<atomic<u32>>;
@group(0) @binding(11) var<storage, read_write> diagnostics: array<atomic<u32>>;
@group(0) @binding(12) var<storage, read> scene_instances: array<EEngineInstanceRecord>;
@group(0) @binding(13) var<storage, read_write> caster_snapshots: array<LocalCasterSnapshot>;
@group(0) @binding(14) var<storage, read_write> caster_damages: LocalCasterDamages;

// Diagnostics word indices:
// 0: requested_pages, 1: cache_hits, 2: dirty_pages, 3: static_dirty,
// 4: dynamic_only, 5: evicted_slots, 6: overflow_pages, 7: emitted_draw_items,
// 8: opaque_back_items, 9: opaque_none_items, 10: masked_items, 11: active_faces

fn decode_entry_coords(entry: u32) -> vec4u {
  let face = entry / LOCAL_VSM_FACE_STRIDE;
  let local_idx = entry - face * LOCAL_VSM_FACE_STRIDE;
  var mip = 0u;
  var rel = local_idx;
  if (local_idx >= 1360u) {
    mip = 4u;
    rel = local_idx - 1360u;
  } else if (local_idx >= 1344u) {
    mip = 3u;
    rel = local_idx - 1344u;
  } else if (local_idx >= 1280u) {
    mip = 2u;
    rel = local_idx - 1280u;
  } else if (local_idx >= 1024u) {
    mip = 1u;
    rel = local_idx - 1024u;
  }
  let axis = local_vsm_mip_axis(mip);
  let py = rel / axis;
  let px = rel - py * axis;
  return vec4u(face, mip, px, py);
}

@compute @workgroup_size(64)
fn clear_frame(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let face_count = min(constants.viewport_and_lights.w, LOCAL_VSM_MAX_FACES);
  let total_entries = face_count * LOCAL_VSM_FACE_STRIDE;
  let total_words = (total_entries + 31u) / 32u;

  if (i < total_words) {
    requested_bits[i] = 0u;
  }
  if (i < 16u) {
    atomicStore(&diagnostics[i], 0u);
  }
  if (i < 64u) {
    atomicStore(&indirect_args[i], 0u);
  }
  if (i < 6u) {
    atomicStore(&scratch[i], 0u);
  }
  if (i == 0u) {
    atomicStore(&dirty_pages.dirty_count, 0u);
    atomicStore(&dirty_pages.static_dirty_count, 0u);
    atomicStore(&dirty_pages.dynamic_only_count, 0u);
    atomicStore(&dirty_pages.overflow_count, 0u);
    atomicStore(&dirty_face_mask[0], 0u);
    atomicStore(&caster_damages.count, 0u);
    atomicStore(&caster_damages.all_dirty, select(0u, 1u, (constants.partition_and_flags.w & 4u) != 0u));
  }
  if (i < LOCAL_VSM_MAX_FACES) {
    atomicStore(&dirty_face_mask[DIRTY_FACE_HEAD_BASE + i], 0xffffffffu);
  }
  let mask_words = face_count * LOCAL_VSM_FACE_BITSET_WORDS;
  if (i < mask_words) {
    atomicStore(&dirty_face_mask[DIRTY_FACE_BITSET_BASE + i], 0u);
  }
}

const LOCAL_CASTER_RELEVANT_FLAGS: u32 = ${
  GPU_INSTANCE_FLAGS.Active |
  GPU_INSTANCE_FLAGS.CastsShadow |
  GPU_INSTANCE_FLAGS.AlphaTested |
  GPU_INSTANCE_FLAGS.DoubleSided |
  GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow |
  GPU_INSTANCE_FLAGS.GeometryPending
}u;

// Dispatched ONLY on frames where staticSceneVersion changed or snapshots initialize (0 workgroups on static frames).
// Compares each instance's current world AABB against its persistent GPU snapshot and emits moved caster old/new AABBs
// so untouched local lights and untouched shadow pages stay 100% cached when objects move in multi-light scenes.
@compute @workgroup_size(64)
fn collect_caster_damages(@builtin(global_invocation_id) gid: vec3u) {
  let slot = gid.x + gid.y * 65535u * 64u;
  let ctrl = constants.partition_and_flags.w;
  let high_water = ctrl >> 10u;
  if (slot >= high_water || slot >= arrayLength(&scene_instances) || slot >= arrayLength(&caster_snapshots)) {
    return;
  }
  let inst = scene_instances[slot];
  let is_caster =
    (inst.flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow}u) ==
      ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow}u &&
    (inst.flags & ${GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow | GPU_INSTANCE_FLAGS.GeometryPending}u) == 0u;
  var w_min = vec3f(0.0);
  var w_max = vec3f(0.0);
  var flags_key = 0u;
  var rev_key = 0u;
  if (is_caster) {
    let o2w = eengine_instance_current_object_to_world(inst);
    let l_min = inst.bounds_min.xyz;
    let l_max = inst.bounds_max.xyz;
    if (all(l_max >= l_min) && all(abs(l_min) < vec3f(1e18)) && all(abs(l_max) < vec3f(1e18))) {
      let center = (l_min + l_max) * 0.5;
      let half_ext = (l_max - l_min) * 0.5;
      let w_center = (o2w * vec4f(center, 1.0)).xyz;
      let w_ext = abs(o2w[0].xyz) * half_ext.x + abs(o2w[1].xyz) * half_ext.y + abs(o2w[2].xyz) * half_ext.z;
      if (all(abs(w_center) + w_ext < vec3f(1e18))) {
        w_min = w_center - w_ext;
        w_max = w_center + w_ext;
        flags_key = (inst.flags & LOCAL_CASTER_RELEVANT_FLAGS) | 1u;
        rev_key = inst.geometry_record_index ^ (eengine_instance_geometry_generation(inst) << 16u);
      }
    }
  }
  let next_snap = LocalCasterSnapshot(
    vec4f(w_min, bitcast<f32>(flags_key)),
    vec4f(w_max, bitcast<f32>(rev_key))
  );
  if ((ctrl & 1u) != 0u) {
    caster_snapshots[slot] = next_snap;
    return;
  }
  let prev_snap = caster_snapshots[slot];
  let prev_flags = bitcast<u32>(prev_snap.min_flags.w);
  let prev_rev = bitcast<u32>(prev_snap.max_rev.w);
  let changed =
    prev_flags != flags_key ||
    (flags_key != 0u &&
      (prev_rev != rev_key ||
        any(abs(prev_snap.min_flags.xyz - w_min) > vec3f(1e-4)) ||
        any(abs(prev_snap.max_rev.xyz - w_max) > vec3f(1e-4))));
  if (!changed) {
    return;
  }
  caster_snapshots[slot] = next_snap;
  if (prev_flags == 0u && flags_key == 0u) {
    return;
  }
  let idx = atomicAdd(&caster_damages.count, 1u);
  if (idx < LOCAL_MAX_CASTER_DAMAGES) {
    caster_damages.records[idx] = LocalCasterDamage(
      vec4f(prev_snap.min_flags.xyz, select(0.0, 1.0, prev_flags != 0u)),
      vec4f(prev_snap.max_rev.xyz, 0.0),
      vec4f(w_min, select(0.0, 1.0, flags_key != 0u)),
      vec4f(w_max, 0.0)
    );
  } else {
    atomicStore(&caster_damages.all_dirty, 1u);
  }
}

fn aabb_overlaps_face_tile(
  bmin: vec3f,
  bmax: vec3f,
  light_pos: vec3f,
  light_range2: f32,
  vp: mat4x4f,
  tile_lo: vec2f,
  tile_hi: vec2f
) -> bool {
  let cl = clamp(light_pos, bmin, bmax);
  let d = cl - light_pos;
  if (dot(d, d) > light_range2) {
    return false;
  }
  let nx0 = 2.0 * tile_lo.x - 1.0;
  let nx1 = 2.0 * tile_hi.x - 1.0;
  let ny0 = 1.0 - 2.0 * tile_hi.y;
  let ny1 = 1.0 - 2.0 * tile_lo.y;
  var out_l = true;
  var out_r = true;
  var out_b = true;
  var out_t = true;
  var u_min = 2.0;
  var v_min = 2.0;
  var u_max = -1.0;
  var v_max = -1.0;
  var any_in_front = false;
  var straddles_near = false;
  for (var corner = 0u; corner < 8u; corner++) {
    let p = vec3f(
      select(bmin.x, bmax.x, (corner & 1u) != 0u),
      select(bmin.y, bmax.y, (corner & 2u) != 0u),
      select(bmin.z, bmax.z, (corner & 4u) != 0u)
    );
    let clip = vp * vec4f(p, 1.0);
    // Exact homogeneous 4-plane tile-frustum separation (valid for both clip.w > 0 and clip.w <= 0
    // because all four tile planes pass through the light origin; eliminates false whole-face dirtying
    // when a moving caster straddles z = 0 outside a cube face's 90-deg frustum).
    out_l = out_l && (clip.x < nx0 * clip.w);
    out_r = out_r && (clip.x > nx1 * clip.w);
    out_b = out_b && (clip.y < ny0 * clip.w);
    out_t = out_t && (clip.y > ny1 * clip.w);
    if (clip.w <= 1e-4) {
      straddles_near = true;
    } else {
      any_in_front = true;
      let inv_w = 1.0 / clip.w;
      let u = clip.x * inv_w * 0.5 + 0.5;
      let v = 0.5 - clip.y * inv_w * 0.5;
      u_min = min(u_min, u);
      v_min = min(v_min, v);
      u_max = max(u_max, u);
      v_max = max(v_max, v);
    }
  }
  if (!any_in_front || out_l || out_r || out_b || out_t) {
    return false;
  }
  if (straddles_near) {
    return true;
  }
  return u_max >= tile_lo.x && u_min <= tile_hi.x && v_max >= tile_lo.y && v_min <= tile_hi.y;
}

@compute @workgroup_size(64)
fn invalidate_stale_slots(@builtin(global_invocation_id) gid: vec3u) {
  let local_slot = gid.x;
  let slot_count = constants.atlas_and_frame.z;
  if (local_slot >= slot_count) {
    return;
  }
  let slot_meta = meta_table[local_slot];
  if ((slot_meta.flags & LOCAL_VSM_FLAG_ALLOCATED) == 0u) {
    return;
  }
  let face = slot_meta.face_and_mip & 0xffffu;
  let face_count = constants.viewport_and_lights.w;
  var stale = face >= face_count;
  if (!stale) {
    let proj = face_projections[face];
    let ctrl_inv = constants.partition_and_flags.w;
    if ((ctrl_inv & 4u) != 0u || proj.face_info.z != slot_meta.transform_gen) {
      stale = true;
    } else if (proj.face_info.w != slot_meta.static_version) {
      let ctrl = ctrl_inv;
      let revert_dyn = (ctrl & 8u) != 0u;
      let global_fallback = revert_dyn || (ctrl & 4u) != 0u || atomicLoad(&caster_damages.all_dirty) != 0u;
      if (global_fallback) {
        stale = true;
      } else if ((ctrl & 2u) != 0u) {
        let dmg_count = min(atomicLoad(&caster_damages.count), LOCAL_MAX_CASTER_DAMAGES);
        if (dmg_count > 0u) {
          let mip = (slot_meta.face_and_mip >> 16u) & 0xfu;
          let px = (slot_meta.face_and_mip >> 20u) & 0x3fu;
          let py = (slot_meta.face_and_mip >> 26u) & 0x3fu;
          let axis_f = f32(local_vsm_mip_axis(mip));
          let gutter_uv = 5.0 / (axis_f * f32(LOCAL_VSM_PAGE_SIZE));
          let tile_lo = vec2f(f32(px), f32(py)) / axis_f - vec2f(gutter_uv);
          let tile_hi = vec2f(f32(px + 1u), f32(py + 1u)) / axis_f + vec2f(gutter_uv);
          let l_pos = proj.light_pos_and_range.xyz;
          let l_range2 = proj.light_pos_and_range.w * proj.light_pos_and_range.w;
          for (var d = 0u; d < dmg_count; d++) {
            let dmg = caster_damages.records[d];
            if (dmg.old_min.w > 0.5 && aabb_overlaps_face_tile(dmg.old_min.xyz, dmg.old_max.xyz, l_pos, l_range2, proj.light_view_proj, tile_lo, tile_hi)) {
              stale = true;
              break;
            }
            if (dmg.new_min.w > 0.5 && aabb_overlaps_face_tile(dmg.new_min.xyz, dmg.new_max.xyz, l_pos, l_range2, proj.light_view_proj, tile_lo, tile_hi)) {
              stale = true;
              break;
            }
          }
        }
      }
      if (!stale) {
        // Advance surviving untouched slot to the current staticSceneVersion so touch_and_collect_misses
        // treats it as a 100% cache hit (0 raster work!).
        meta_table[local_slot].static_version = proj.face_info.w;
        let entry_keep = slot_meta.virtual_entry;
        if (entry_keep < LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_STRIDE) {
          let pe_keep = page_table[entry_keep];
          if ((pe_keep.slot_and_flags & 0xffffu) == local_slot) {
            page_table[entry_keep].gen_and_version = proj.face_info.z ^ proj.face_info.w;
          }
        }
      }
    }
  }
  if (stale) {
    let entry = slot_meta.virtual_entry;
    if (entry < LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_STRIDE) {
      let pe = page_table[entry];
      if ((pe.slot_and_flags & 0xffffu) == local_slot && (pe.slot_and_flags & (LOCAL_VSM_FLAG_ALLOCATED << 16u)) != 0u) {
        page_table[entry] = LocalVsmPageEntry(0u, 0u);
        sampling_descriptors[entry] = 0u;
      }
    }
    meta_table[local_slot].flags = 0u;
    meta_table[local_slot].last_visited = 0u;
  }
}

@compute @workgroup_size(64)
fn touch_and_collect_misses(@builtin(global_invocation_id) gid: vec3u) {
  let word_idx = gid.x;
  let face_count = min(constants.viewport_and_lights.w, LOCAL_VSM_MAX_FACES);
  let total_words = (face_count * LOCAL_VSM_FACE_STRIDE + 31u) / 32u;
  if (word_idx >= total_words) {
    return;
  }
  var bits = requested_bits[word_idx];
  if (bits == 0u) {
    return;
  }
  let frame_serial = constants.atlas_and_frame.w;
  let slot_count = constants.atlas_and_frame.z;
  let base_entry = word_idx * 32u;

  while (bits != 0u) {
    let bit = countTrailingZeros(bits);
    bits &= ~(1u << bit);
    let entry = base_entry + bit;
    let face = entry / LOCAL_VSM_FACE_STRIDE;
    let rel = entry - face * LOCAL_VSM_FACE_STRIDE;
    if (face >= face_count || rel >= LOCAL_VSM_ENTRIES_PER_FACE) {
      continue;
    }

    atomicAdd(&diagnostics[0], 1u);
    let pe = page_table[entry];
    let local_slot = pe.slot_and_flags & 0xffffu;
    let flags = (pe.slot_and_flags >> 16u) & 0xffu;
    let proj = face_projections[face];

    var hit = false;
    if (
      (flags & (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID)) == (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID) &&
      local_slot < slot_count
    ) {
      let slot_meta = meta_table[local_slot];
      if (
        (slot_meta.flags & (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID)) == (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID) &&
        slot_meta.virtual_entry == entry &&
        slot_meta.transform_gen == proj.face_info.z &&
        slot_meta.static_version == proj.face_info.w
      ) {
        hit = true;
        meta_table[local_slot].last_visited = frame_serial;
        atomicAdd(&diagnostics[1], 1u);
      }
    }

    if (!hit) {
      let prio = max(priority_table[entry], 1u);
      let local_idx = entry % LOCAL_VSM_FACE_STRIDE;
      // Strict 3-tier priority queue:
      //   Tier 0 (mip 4: local_idx >= 1360, 2x2 root fallback, <= 4*faces pages): ALWAYS allocated FIRST
      //     so 8 simultaneously moving lights (28 faces -> <= 112 root pages) NEVER miss mip 4 / NEVER flash black!
      //   Tier 1 (mip 3: local_idx in 1344..1359, 4x4 mid-coarse): allocated SECOND.
      //   Tier 2 (mip 0..2: local_idx < 1344, fine detail): allocated THIRD with remaining dirty budget.
      if (local_idx >= 1360u) {
        let r_idx = atomicAdd(&scratch[5], 1u);
        if (r_idx < 1024u) {
          atomicStore(&scratch[SCRATCH_ROOT_BASE + r_idx * 2u], entry);
          atomicStore(&scratch[SCRATCH_ROOT_BASE + r_idx * 2u + 1u], prio);
        }
      } else if (local_idx >= 1344u) {
        let c_idx = atomicAdd(&scratch[3], 1u);
        if (c_idx < 32768u) {
          atomicStore(&scratch[SCRATCH_COARSE_BASE + c_idx * 2u], entry);
          atomicStore(&scratch[SCRATCH_COARSE_BASE + c_idx * 2u + 1u], prio);
        }
      } else {
        let miss_idx = atomicAdd(&scratch[0], 1u);
        if (miss_idx < 32764u) {
          atomicStore(&scratch[SCRATCH_MISS_BASE + miss_idx * 2u], entry);
          atomicStore(&scratch[SCRATCH_MISS_BASE + miss_idx * 2u + 1u], prio);
        }
      }
    }
  }
}

@compute @workgroup_size(64)
fn collect_free_slots(@builtin(global_invocation_id) gid: vec3u) {
  let local_slot = gid.x;
  let slot_count = constants.atlas_and_frame.z;
  if (local_slot >= slot_count) {
    return;
  }
  let frame_serial = constants.atlas_and_frame.w;
  let slot_meta = meta_table[local_slot];
  if ((slot_meta.flags & LOCAL_VSM_FLAG_ALLOCATED) == 0u) {
    let idx = atomicAdd(&scratch[1], 1u);
    if (idx < 16384u) {
      atomicStore(&scratch[SCRATCH_FREE_BASE + idx], local_slot);
    }
  } else if (slot_meta.last_visited != frame_serial) {
    let ctrl_flags = constants.partition_and_flags.w;
    let use_half = (ctrl_flags & 32u) != 0u;
    let sweep_win = select(18u, 6u, use_half);
    let age = frame_serial - slot_meta.last_visited;
    let local_idx = slot_meta.virtual_entry % LOCAL_VSM_FACE_STRIDE;
    let is_coarse = local_idx >= 1344u;
    // Protect active pages still within the 4x4/2x2 subpixel demand sweep window from LRU thrashing!
    if ((!is_coarse && age > sweep_win) || (is_coarse && age > 32u)) {
      let idx = atomicAdd(&scratch[2], 1u);
      if (idx < 16384u) {
        atomicStore(&scratch[SCRATCH_LRU_BASE + idx], local_slot);
      }
    } else if (!is_coarse && age >= 2u) {
      let idx = atomicAdd(&scratch[4], 1u);
      if (idx < 16384u) {
        atomicStore(&scratch[SCRATCH_WARM_LRU_BASE + idx], local_slot);
      }
    }
  }
}

@compute @workgroup_size(64)
fn allocate_and_emit_dirty(@builtin(global_invocation_id) gid: vec3u) {
  let miss_idx = gid.x;
  let root_count = min(atomicLoad(&scratch[5]), 1024u);
  let coarse_count = min(atomicLoad(&scratch[3]), 32768u);
  let fine_count = min(atomicLoad(&scratch[0]), 32764u);
  let coarse_total = root_count + coarse_count;
  let miss_count = coarse_total + fine_count;
  if (miss_idx >= miss_count) {
    return;
  }
  let free_count = min(atomicLoad(&scratch[1]), 16384u);
  let stale_count = min(atomicLoad(&scratch[2]), 16384u);
  let warm_count = min(atomicLoad(&scratch[4]), 16384u);
  let dirty_budget = min(constants.partition_and_flags.z, constants.atlas_and_frame.z);
  let is_coarse_miss = miss_idx < coarse_total;
  let usable_slots = free_count + stale_count + select(0u, warm_count, is_coarse_miss);

  if (miss_idx >= usable_slots || miss_idx >= dirty_budget) {
    atomicAdd(&dirty_pages.overflow_count, 1u);
    atomicAdd(&diagnostics[6], 1u);
    return;
  }

  var local_slot: u32;
  var evicted = false;
  if (miss_idx < free_count) {
    local_slot = atomicLoad(&scratch[SCRATCH_FREE_BASE + miss_idx]);
  } else if (miss_idx < free_count + stale_count) {
    local_slot = atomicLoad(&scratch[SCRATCH_LRU_BASE + (miss_idx - free_count)]);
    evicted = true;
  } else {
    local_slot = atomicLoad(&scratch[SCRATCH_WARM_LRU_BASE + (miss_idx - free_count - stale_count)]);
    evicted = true;
  }

  var entry: u32;
  if (miss_idx < root_count) {
    entry = atomicLoad(&scratch[SCRATCH_ROOT_BASE + miss_idx * 2u]);
  } else if (miss_idx < coarse_total) {
    entry = atomicLoad(&scratch[SCRATCH_COARSE_BASE + (miss_idx - root_count) * 2u]);
  } else {
    entry = atomicLoad(&scratch[SCRATCH_MISS_BASE + (miss_idx - coarse_total) * 2u]);
  }
  let coords = decode_entry_coords(entry);
  let face = coords.x;
  let mip = coords.y;
  let px = coords.z;
  let py = coords.w;
  let proj = face_projections[face];
  let frame_serial = constants.atlas_and_frame.w;

  // Evict previous owner cleanly before reassigning this physical slot.
  if (evicted) {
    let old_meta = meta_table[local_slot];
    if ((old_meta.flags & LOCAL_VSM_FLAG_ALLOCATED) != 0u) {
      let old_entry = old_meta.virtual_entry;
      if (old_entry < LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_STRIDE && old_entry != entry) {
        page_table[old_entry] = LocalVsmPageEntry(0u, 0u);
        sampling_descriptors[old_entry] = 0u;
      }
      atomicAdd(&diagnostics[5], 1u);
    }
  }

  let global_slot = constants.atlas_and_frame.y + local_slot;
  let atlas_axis = max(constants.atlas_and_frame.x, 1u);
  let slot_y = global_slot / atlas_axis;
  let slot_x = global_slot - slot_y * atlas_axis;

  let new_flags = LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID | LOCAL_VSM_FLAG_STATIC_CACHED;
  page_table[entry] = LocalVsmPageEntry(
    (local_slot & 0xffffu) | ((new_flags & 0xffu) << 16u) | ((mip & 0xffu) << 24u),
    proj.face_info.z ^ proj.face_info.w
  );
  meta_table[local_slot] = LocalVsmMetaEntry(
    entry,
    (face & 0xffffu) | ((mip & 0xfu) << 16u) | ((px & 0x3fu) << 20u) | ((py & 0x3fu) << 26u),
    frame_serial,
    new_flags,
    proj.face_info.z,
    proj.face_info.w,
    0u,
    0u
  );
  sampling_descriptors[entry] = local_vsm_pack_descriptor(slot_x, slot_y, mip, LOCAL_VSM_DESC_VALID);

  let dirty_idx = atomicAdd(&dirty_pages.dirty_count, 1u);
  atomicAdd(&dirty_pages.static_dirty_count, 1u);
  atomicAdd(&diagnostics[2], 1u);
  atomicAdd(&diagnostics[3], 1u);

  if (dirty_idx < constants.atlas_and_frame.z) {
    dirty_pages.works[dirty_idx] = LocalVsmDirtyWork(
      face,
      mip,
      (px & 0xffffu) | ((py & 0xffffu) << 16u),
      (slot_x & 0xffffu) | ((slot_y & 0xffffu) << 16u),
      local_slot,
      entry,
      new_flags,
      proj.face_info.z
    );

    // Link into per-face singly-linked dirty list for O(dirtyPagesOfFace) meshlet culling.
    let prev_head = atomicExchange(&dirty_face_mask[DIRTY_FACE_HEAD_BASE + face], dirty_idx);
    atomicStore(&dirty_face_mask[DIRTY_FACE_NEXT_BASE + dirty_idx], prev_head);
    if (prev_head == 0xffffffffu) {
      let active_idx = atomicAdd(&dirty_face_mask[0], 1u);
      if (active_idx < LOCAL_VSM_MAX_FACES) {
        atomicStore(&dirty_face_mask[1u + active_idx], face);
      }
      atomicAdd(&diagnostics[11], 1u);
    }
    let local_idx = entry - face * LOCAL_VSM_FACE_STRIDE;
    atomicOr(
      &dirty_face_mask[DIRTY_FACE_BITSET_BASE + face * LOCAL_VSM_FACE_BITSET_WORDS + (local_idx >> 5u)],
      1u << (local_idx & 31u)
    );
  }
}

@compute @workgroup_size(1)
fn finalize_indirect() {
  let dirty_count = min(atomicLoad(&dirty_pages.dirty_count), constants.atlas_and_frame.z);
  let miss_count = atomicLoad(&scratch[5]) + atomicLoad(&scratch[3]) + atomicLoad(&scratch[0]);
  if (miss_count > dirty_count) {
    let overflow = miss_count - dirty_count;
    atomicStore(&dirty_pages.overflow_count, overflow);
    atomicStore(&diagnostics[6], overflow);
  }
  // Slot 0 (words 0..3): Clear pass drawIndirect (6 vertices per dirty page quad).
  atomicStore(&indirect_args[0], 6u);
  atomicStore(&indirect_args[1], dirty_count);
  atomicStore(&indirect_args[2], 0u);
  atomicStore(&indirect_args[3], 0u);

  // Slot 1 (words 4..7): Opaque Back-Cull raster drawIndirect (384 vertices = 128 tris max per meshlet).
  atomicStore(&indirect_args[4], 384u);
  atomicStore(&indirect_args[5], 0u);
  atomicStore(&indirect_args[6], 0u);
  atomicStore(&indirect_args[7], 0u);

  // Slot 2 (words 8..11): Opaque Double-Sided raster drawIndirect.
  atomicStore(&indirect_args[8], 384u);
  atomicStore(&indirect_args[9], 0u);
  atomicStore(&indirect_args[10], 0u);
  atomicStore(&indirect_args[11], 0u);

  // Slot 3 (words 12..15): AlphaTested Masked raster drawIndirect (0 instances on opaque scenes).
  atomicStore(&indirect_args[12], 384u);
  atomicStore(&indirect_args[13], 0u);
  atomicStore(&indirect_args[14], 0u);
  atomicStore(&indirect_args[15], 0u);
}
`;
