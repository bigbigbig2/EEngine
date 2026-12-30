import { WIND_FIELD_UNIFORM_WGSL, WIND_FIELD_FLAG_ACTIVE, WIND_FIELD_FLAG_CLEAR_TO_REST } from "../foliage/foliage_wind.js";
/**
 * GPU-driven residency allocator for Local Light VSM (R2.09 Static Depth + Sparse Dynamic Overlay):
 *   1. clear_frame: resets per-frame request/dirty/indirect/overlay/diagnostic scratch.
 *   2. collect_caster_damages: classifies static vs dynamic-only caster AABB deltas.
 *   3. invalidate_stale_slots: evicts static/light-moved pages; preserves cached static slots on
 *      dynamic-only caster motion by flagging LOCAL_VSM_FLAG_DIRTY | LOCAL_VSM_FLAG_DYNAMIC_ONLY.
 *   4. touch_and_collect_misses: hits cached slots (protecting live composite slots too), queues
 *      dynamic-only overlay refreshes separately from static misses.
 *   5. collect_free_slots: builds free/LRU queues for BOTH static slots and composite overlay pool.
 *   6. allocate_and_emit_dirty: allocates static misses & emits dynamic-only works without fake static_dirty.
 *   7. finalize_indirect / reset_batch_state / prepare_dynamic_overlay / finalize_dynamic_overlay:
 *      exact on-demand composite slot pairing, 6-bin indirect dispatch, and instant vacated-slot release.
 */
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { LOCAL_VSM_ABI_WGSL } from "../../gpu/GpuLocalVsmAbi.js";
import { LOCAL_VSM_OVERLAY_STATE_BASE_WORDS, LOCAL_VSM_STATIC_COST_BASE_WORDS } from "../../render/vsm/LocalVsmResources.js";

export const LOCAL_VSM_MAX_CASTER_DAMAGES_WGSL = 512;

export const VSM_LOCAL_ALLOCATE_WGSL = /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${WIND_FIELD_UNIFORM_WGSL}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,
  viewport_and_lights: vec4u, // width, height, lightCount, faceCount
  atlas_and_frame: vec4u,     // atlasPagesPerAxis, localSlotBase, localSlotCount, frameSerial
  partition_and_flags: vec4u, // atlasDimension, staticSceneVersion, dirtyBudget | (compPoolCount << 16), flags | (instanceHighWater << 10)
}

struct LocalCasterSnapshot {
  min_flags: vec4f, // xyz = world AABB min, w = bitcast<f32>(flags_key | (is_dyn << 31))
  max_rev: vec4f,   // xyz = world AABB max, w = bitcast<f32>(rev_key)
}

struct LocalCasterDamage {
  old_min: vec4f, // xyz = prior world min, w = 1.0 if valid caster else 0.0
  old_max: vec4f, // xyz = prior world max, w = 1.0 if static damage else 0.0 (dynamic-only)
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

// Reuses draw_items buffer during allocation as transient miss queues & static free-slot list:
//   [0] = fine_miss_count (mip 0..2), [1] = free_count, [2] = stale_lru_count,
//   [3] = coarse_miss_count (mip 3), [4] = warm_lru_count (non-coarse only, evictable by mip 3/4),
//   [5] = root_miss_count (mip 4: 2x2 root fallback, <= 512 entries, ALWAYS allocated strictly FIRST!)
//   [6] = dyn_only_count (cached static pages needing dynamic overlay refresh only)
const SCRATCH_MISS_BASE: u32 = 16u;
const SCRATCH_COARSE_BASE: u32 = 65536u;
const SCRATCH_FREE_BASE: u32 = 131072u;
const SCRATCH_LRU_BASE: u32 = 147456u;
const SCRATCH_WARM_LRU_BASE: u32 = 163840u;
const SCRATCH_ROOT_BASE: u32 = 196608u;
const SCRATCH_DYN_ONLY_BASE: u32 = 200000u;

// dirty_face_mask layout:
//   [0]: active_face_count
//   [1..127]: active_face_indices (up to 127)
//   [128..255]: face_dirty_head[face] (0xffffffff = empty, singly-linked list into dirty_pages.works)
//   [256..5759]: per-face bitset (face * 43 + word)
//   [5760..9855]: per-dirty-work next index in face linked list
//   [OVERLAY_STATE_BASE..]: sparse dynamic overlay state (masks, active list, composite free/LRU pools)
const DIRTY_FACE_HEAD_BASE: u32 = 128u;
const DIRTY_FACE_BITSET_BASE: u32 = 256u;
const DIRTY_FACE_NEXT_BASE: u32 = 256u + LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_BITSET_WORDS;

const OVERLAY_STATE_BASE: u32 = ${LOCAL_VSM_OVERLAY_STATE_BASE_WORDS}u;
const STATIC_COST_BASE: u32 = ${LOCAL_VSM_STATIC_COST_BASE_WORDS}u;
// Private transient refresh request: previous unified depth is not a static-cache product.
const REBUILD_IN_PLACE: u32 = 64u;
const SCRATCH_STATIC_DRAW_SUM: u32 = 7u;
const SCRATCH_STATIC_DRAW_KNOWN: u32 = 8u;
const SCRATCH_STATIC_DRAW_UNKNOWN: u32 = 9u;
const OVERLAY_BATCH_ACTIVE_COUNT: u32 = OVERLAY_STATE_BASE + 0u;
const OVERLAY_COMP_CURSOR: u32 = OVERLAY_STATE_BASE + 1u;
const OVERLAY_FREE_COMP_COUNT: u32 = OVERLAY_STATE_BASE + 2u;
const OVERLAY_LRU_COMP_COUNT: u32 = OVERLAY_STATE_BASE + 3u;
const OVERLAY_BATCH_MASK_BASE: u32 = OVERLAY_STATE_BASE + 4u;
const OVERLAY_FRAME_MASK_BASE: u32 = OVERLAY_STATE_BASE + 36u;
const OVERLAY_SEEDED_MASK_BASE: u32 = OVERLAY_STATE_BASE + 68u;
const OVERLAY_ACTIVE_LIST_BASE: u32 = OVERLAY_STATE_BASE + 100u;
const OVERLAY_FREE_COMP_BASE: u32 = OVERLAY_STATE_BASE + 1124u;
const OVERLAY_LRU_COMP_BASE: u32 = OVERLAY_STATE_BASE + 2148u;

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
@group(0) @binding(15) var<uniform> foliage_wind_uniform: WindFieldUniform;

fn wind_requires_damage() -> bool {
  return (bitcast<u32>(foliage_wind_uniform.domain_params.z) & (${WIND_FIELD_FLAG_ACTIVE}u | ${WIND_FIELD_FLAG_CLEAR_TO_REST}u)) != 0u;
}

// Diagnostics word indices:
// 0: requested_pages, 1: cache_hits, 2: dirty_pages, 3: static_dirty,
// 4: dynamic_only, 5: evicted_slots, 6: overflow_pages, 7: emitted_draw_items,
// 8: opaque_back_items, 9: opaque_none_items, 10: masked_items, 11: active_faces

fn comp_pool_count_const() -> u32 {
  return min(constants.partition_and_flags.z >> 16u, constants.atlas_and_frame.z);
}

fn detach_composite_slot(comp_slot: u32) {
  let slot_count = constants.atlas_and_frame.z;
  if (comp_slot >= slot_count || comp_slot >= arrayLength(&meta_table)) {
    return;
  }
  let cm = meta_table[comp_slot];
  if ((cm.flags & (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_COMPOSITE_SLOT)) ==
      (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_COMPOSITE_SLOT)) {
    let owner = cm.reserved0;
    let entry = cm.virtual_entry;
    if (owner < slot_count && owner != comp_slot && owner < arrayLength(&meta_table)) {
      let om = meta_table[owner];
      if (om.reserved0 == comp_slot + 1u) {
        meta_table[owner].reserved0 = 0u;
        if (
          (om.flags & (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID)) ==
            (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID) &&
          om.virtual_entry == entry &&
          entry < LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_STRIDE
        ) {
          // The prior composite included dynamic casters. Its static backing
          // does not prove those casters are absent from the current demand.
          meta_table[owner].flags |= LOCAL_VSM_FLAG_DIRTY | LOCAL_VSM_FLAG_DYNAMIC_ONLY;
          page_table[entry].slot_and_flags |= (LOCAL_VSM_FLAG_DIRTY | LOCAL_VSM_FLAG_DYNAMIC_ONLY) << 16u;
          sampling_descriptors[entry] = 0u;
        }
      }
    }
  }
  meta_table[comp_slot].flags = 0u;
  meta_table[comp_slot].last_visited = 0u;
  meta_table[comp_slot].reserved0 = 0u;
}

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

fn slot_to_atlas_xy(local_slot: u32) -> vec2u {
  let global_slot = constants.atlas_and_frame.y + local_slot;
  let atlas_axis = max(constants.atlas_and_frame.x, 1u);
  let slot_y = global_slot / atlas_axis;
  let slot_x = global_slot - slot_y * atlas_axis;
  return vec2u(slot_x, slot_y);
}

fn free_paired_comp_slot(static_slot: u32, comp_p1: u32) {
  if (comp_p1 == 0u) {
    return;
  }
  let comp_slot = comp_p1 - 1u;
  let slot_count = constants.atlas_and_frame.z;
  if (comp_slot < slot_count && comp_slot != static_slot && comp_slot < arrayLength(&meta_table)) {
    let cm = meta_table[comp_slot];
    if ((cm.flags & LOCAL_VSM_FLAG_COMPOSITE_SLOT) != 0u && cm.reserved0 == static_slot) {
      meta_table[comp_slot].flags = 0u;
      meta_table[comp_slot].last_visited = 0u;
      meta_table[comp_slot].reserved0 = 0u;
    }
  }
}

@compute @workgroup_size(64)
fn clear_frame(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let face_count = min(constants.viewport_and_lights.w, LOCAL_VSM_MAX_FACES);
  let total_entries = face_count * LOCAL_VSM_FACE_STRIDE;
  let total_words = (total_entries + 31u) / 32u;

  if (i < total_words && (constants.partition_and_flags.w & 512u) == 0u) {
    requested_bits[i] = 0u;
  }
  if (i < 16u) {
    atomicStore(&diagnostics[i], 0u);
    atomicStore(&scratch[i], 0u);
  }
  if (i < 64u) {
    atomicStore(&indirect_args[i], 0u);
  }
  if (i < 100u) {
    atomicStore(&dirty_face_mask[OVERLAY_STATE_BASE + i], 0u);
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

const LOCAL_CASTER_DYNAMIC_FLAGS: u32 = ${
  GPU_INSTANCE_FLAGS.DynamicShadowCaster | GPU_INSTANCE_FLAGS.WindAnimated
}u;

// Dispatched ONLY on frames where staticSceneVersion changed or snapshots initialize (0 workgroups on static frames).
// Classifies static changes (topology/flags/rev/static-dynamic membership transition) vs dynamic-only transform motion
// so moving casters update ONLY a sparse dynamic overlay without invalidating immutable cached static depth!
@compute @workgroup_size(64)
fn collect_caster_damages(@builtin(global_invocation_id) gid: vec3u) {
  let slot = gid.x + gid.y * 65535u * 64u;
  let ctrl = constants.partition_and_flags.w;
  let high_water = ctrl >> 10u;
  if (slot >= high_water || slot >= arrayLength(&scene_instances) || slot >= arrayLength(&caster_snapshots)) {
    return;
  }
  let inst = scene_instances[slot];
  let wind_animated = (inst.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u;
  let wind_changed = wind_animated && wind_requires_damage();
  if ((ctrl & 3u) == 0u && !wind_changed) { return; }
  let is_caster =
    (inst.flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow}u) ==
      ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow}u &&
    (inst.flags & ${GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow | GPU_INSTANCE_FLAGS.GeometryPending}u) == 0u;
  var w_min = vec3f(0.0);
  var w_max = vec3f(0.0);
  var base_flags = 0u;
  var rev_key = 0u;
  var curr_is_dyn = false;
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
        let wind_pad = select(0.0, max(0.0, foliage_wind_uniform.domain_params.y),
          wind_animated && (bitcast<u32>(foliage_wind_uniform.domain_params.z) & ${WIND_FIELD_FLAG_ACTIVE}u) != 0u);
        w_min = w_center - w_ext - vec3f(wind_pad);
        w_max = w_center + w_ext + vec3f(wind_pad);
        base_flags = ((inst.flags & LOCAL_CASTER_RELEVANT_FLAGS) | 1u) & 0x7fffffffu;
        rev_key = inst.geometry_record_index ^ (eengine_instance_geometry_generation(inst) << 16u);
        curr_is_dyn =
          !eengine_instance_motion_identity(inst) ||
          inst.dynamic_revision != 0u ||
          (inst.flags & LOCAL_CASTER_DYNAMIC_FLAGS) != 0u;
      }
    }
  }
  let flags_key = base_flags | select(0u, 0x80000000u, curr_is_dyn);
  let next_snap = LocalCasterSnapshot(
    vec4f(w_min, bitcast<f32>(flags_key)),
    vec4f(w_max, bitcast<f32>(rev_key))
  );
  if ((ctrl & 1u) != 0u) {
    caster_snapshots[slot] = next_snap;
    return;
  }
  let prev_snap = caster_snapshots[slot];
  let prev_flags_full = bitcast<u32>(prev_snap.min_flags.w);
  let prev_is_dyn = (prev_flags_full & 0x80000000u) != 0u;
  let prev_base_flags = prev_flags_full & 0x7fffffffu;
  let prev_rev = bitcast<u32>(prev_snap.max_rev.w);
  let aabb_changed =
    any(abs(prev_snap.min_flags.xyz - w_min) > vec3f(1e-4)) ||
    any(abs(prev_snap.max_rev.xyz - w_max) > vec3f(1e-4));
  let membership_changed = prev_is_dyn != curr_is_dyn;
  let changed =
    wind_changed ||
    prev_base_flags != base_flags ||
    membership_changed ||
    (base_flags != 0u && (prev_rev != rev_key || aabb_changed));
  if (!changed) {
    return;
  }
  caster_snapshots[slot] = next_snap;
  if (prev_base_flags == 0u && base_flags == 0u) {
    return;
  }
  let overlay_enabled = comp_pool_count_const() > 0u;
  let is_static_dmg =
    !overlay_enabled ||
    prev_base_flags != base_flags ||
    prev_rev != rev_key ||
    membership_changed ||
    !curr_is_dyn;
  let idx = atomicAdd(&caster_damages.count, 1u);
  if (idx < LOCAL_MAX_CASTER_DAMAGES) {
    caster_damages.records[idx] = LocalCasterDamage(
      vec4f(prev_snap.min_flags.xyz, select(0.0, 1.0, prev_base_flags != 0u)),
      vec4f(prev_snap.max_rev.xyz, select(0.0, 1.0, is_static_dmg)),
      vec4f(w_min, select(0.0, 1.0, base_flags != 0u)),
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
  if ((slot_meta.flags & LOCAL_VSM_FLAG_ALLOCATED) == 0u || (slot_meta.flags & LOCAL_VSM_FLAG_COMPOSITE_SLOT) != 0u) {
    return;
  }
  let face = slot_meta.face_and_mip & 0xffffu;
  let face_count = constants.viewport_and_lights.w;
  var static_stale = face >= face_count;
  var dynamic_hit = false;
  if (!static_stale) {
    let proj = face_projections[face];
    let ctrl_inv = constants.partition_and_flags.w;
    if ((ctrl_inv & 4u) != 0u || proj.face_info.z != slot_meta.transform_gen) {
      static_stale = true;
    } else if (proj.face_info.w != slot_meta.static_version || ((ctrl_inv & 128u) != 0u && wind_requires_damage())) {
      let revert_dyn = (ctrl_inv & 8u) != 0u;
      let global_fallback = revert_dyn || (ctrl_inv & 4u) != 0u || atomicLoad(&caster_damages.all_dirty) != 0u;
      if (global_fallback) {
        static_stale = true;
      } else if ((ctrl_inv & (2u | 128u)) != 0u) {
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
            let hit_old =
              dmg.old_min.w > 0.5 &&
              aabb_overlaps_face_tile(dmg.old_min.xyz, dmg.old_max.xyz, l_pos, l_range2, proj.light_view_proj, tile_lo, tile_hi);
            let hit_new =
              !hit_old &&
              dmg.new_min.w > 0.5 &&
              aabb_overlaps_face_tile(dmg.new_min.xyz, dmg.new_max.xyz, l_pos, l_range2, proj.light_view_proj, tile_lo, tile_hi);
            if (hit_old || hit_new) {
              if (dmg.old_max.w > 0.5) {
                static_stale = true;
                break;
              } else {
                dynamic_hit = true;
              }
            }
          }
        }
      }
      if (!static_stale) {
        let can_refresh = dynamic_hit && comp_pool_count_const() > 1u;
        let can_overlay = dynamic_hit && comp_pool_count_const() > 0u && (slot_meta.flags & LOCAL_VSM_FLAG_STATIC_CACHED) != 0u;
        if (dynamic_hit && !can_overlay && !can_refresh) {
          static_stale = true;
        } else {
          // Preserve immutable cached static depth slot! On dynamic-only hit, flag DIRTY | DYNAMIC_ONLY
          // so touch_and_collect_misses queues ONLY a sparse dynamic overlay update (0 static redraw!).
          meta_table[local_slot].static_version = proj.face_info.w;
          let next_flags = select(
            slot_meta.flags,
            slot_meta.flags | LOCAL_VSM_FLAG_DIRTY | select(REBUILD_IN_PLACE, LOCAL_VSM_FLAG_DYNAMIC_ONLY, can_overlay),
            dynamic_hit
          );
          if (dynamic_hit) {
            meta_table[local_slot].flags = next_flags;
          }
          let entry_keep = slot_meta.virtual_entry;
          if (entry_keep < LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_STRIDE) {
            let pe_keep = page_table[entry_keep];
            if ((pe_keep.slot_and_flags & 0xffffu) == local_slot) {
              if (dynamic_hit) {
                let mip_bits = pe_keep.slot_and_flags & 0xff000000u;
                page_table[entry_keep].slot_and_flags =
                  (local_slot & 0xffffu) | ((next_flags & 0x3fu) << 16u) | mip_bits;
                // Old unified depth cannot certify a pending refresh before actual draw.
                if ((next_flags & REBUILD_IN_PLACE) != 0u) { sampling_descriptors[entry_keep] = 0u; }
              }
              page_table[entry_keep].gen_and_version = proj.face_info.z ^ proj.face_info.w;
            }
          }
        }
      }
    }
  }
  if (static_stale) {
    free_paired_comp_slot(local_slot, slot_meta.reserved0);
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
    meta_table[local_slot].reserved0 = 0u;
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

    var handled = false;
    if (
      (flags & (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID)) == (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID) &&
      local_slot < slot_count
    ) {
      let slot_meta = meta_table[local_slot];
      if (
        (slot_meta.flags & (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID | LOCAL_VSM_FLAG_COMPOSITE_SLOT)) ==
          (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID) &&
        slot_meta.virtual_entry == entry &&
        slot_meta.transform_gen == proj.face_info.z &&
        slot_meta.static_version == proj.face_info.w
      ) {
        meta_table[local_slot].last_visited = frame_serial;
        let comp_p1 = slot_meta.reserved0;
        if (comp_p1 != 0u) {
          let cs = comp_p1 - 1u;
          if (
            cs < slot_count &&
            cs != local_slot &&
            (meta_table[cs].flags & LOCAL_VSM_FLAG_COMPOSITE_SLOT) != 0u &&
            meta_table[cs].reserved0 == local_slot
          ) {
            meta_table[cs].last_visited = frame_serial;
          }
        }
        if ((slot_meta.flags & LOCAL_VSM_FLAG_DIRTY) == 0u) {
          handled = true;
          atomicAdd(&diagnostics[1], 1u);
        } else if (
          (slot_meta.flags & REBUILD_IN_PLACE) != 0u || (
            comp_pool_count_const() > 0u &&
            (slot_meta.flags & (LOCAL_VSM_FLAG_DYNAMIC_ONLY | LOCAL_VSM_FLAG_STATIC_CACHED)) ==
              (LOCAL_VSM_FLAG_DYNAMIC_ONLY | LOCAL_VSM_FLAG_STATIC_CACHED))
        ) {
          handled = true;
          let cost = atomicLoad(&dirty_face_mask[max(STATIC_COST_BASE, DIRTY_FACE_NEXT_BASE + constants.atlas_and_frame.z) + local_slot]);
          if (cost == 0u) {
            atomicAdd(&scratch[SCRATCH_STATIC_DRAW_UNKNOWN], 1u);
          } else {
            atomicAdd(&scratch[SCRATCH_STATIC_DRAW_KNOWN], 1u);
            atomicAdd(&scratch[SCRATCH_STATIC_DRAW_SUM], min(cost - 1u, 257u));
          }
          let d_idx = atomicAdd(&scratch[6], 1u);
          if (d_idx < 4096u) {
            atomicStore(&scratch[SCRATCH_DYN_ONLY_BASE + d_idx], entry);
          }
        }
      }
    }

    if (!handled) {
      let prio = max(priority_table[entry], 1u);
      let local_idx = entry % LOCAL_VSM_FACE_STRIDE;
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

  // Unified single pool [0, slot_count): static scenes get 100% slot capacity; unvisited composite slots
  // are reclaimed via LRU just like stale static slots.
  if ((slot_meta.flags & LOCAL_VSM_FLAG_ALLOCATED) == 0u) {
    let idx = atomicAdd(&scratch[1], 1u);
    if (idx < 16384u) {
      atomicStore(&scratch[SCRATCH_FREE_BASE + idx], local_slot);
    }
  } else if (slot_meta.last_visited != frame_serial) {
    let age = frame_serial - slot_meta.last_visited;
    if ((slot_meta.flags & LOCAL_VSM_FLAG_COMPOSITE_SLOT) != 0u) {
      if (age >= 2u) {
        let idx = atomicAdd(&scratch[2], 1u);
        if (idx < 16384u) {
          atomicStore(&scratch[SCRATCH_LRU_BASE + idx], local_slot);
        }
      }
      return;
    }
    let ctrl_flags = constants.partition_and_flags.w;
    let use_half = (ctrl_flags & 32u) != 0u;
    let sweep_win = select(18u, 6u, use_half);
    let local_idx = slot_meta.virtual_entry % LOCAL_VSM_FACE_STRIDE;
    let is_coarse = local_idx >= 1344u;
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

fn link_dirty_work(dirty_idx: u32, face: u32, entry: u32) {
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

@compute @workgroup_size(64)
fn allocate_and_emit_dirty(@builtin(global_invocation_id) gid: vec3u) {
  let work_idx = gid.x;
  let root_count = min(atomicLoad(&scratch[5]), 1024u);
  let coarse_count = min(atomicLoad(&scratch[3]), 32768u);
  let dyn_only_count = min(atomicLoad(&scratch[6]), 4096u);
  let fine_count = min(atomicLoad(&scratch[0]), 32764u);
  let coarse_total = root_count + coarse_count;
  let before_fine = coarse_total + dyn_only_count;
  let total_work = before_fine + fine_count;
  if (work_idx >= total_work) {
    return;
  }

  let dirty_budget = min(constants.partition_and_flags.z & 0xffffu, constants.atlas_and_frame.z);
  if (work_idx >= dirty_budget) {
    atomicAdd(&dirty_pages.overflow_count, 1u);
    atomicAdd(&diagnostics[6], 1u);
    return;
  }

  let frame_serial = constants.atlas_and_frame.w;
  let slot_count = constants.atlas_and_frame.z;

  // Measured low-work region: below the small-domain crossing (~213 saved draw items across
  // 17–22 affected pages). Unknown or middle/high complexity stays on immutable overlay;
  // capacity-one stays on the existing bounded fallback path. No screen/quality shortcut.
  let known_cost = atomicLoad(&scratch[SCRATCH_STATIC_DRAW_KNOWN]);
  let static_draw_sum = atomicLoad(&scratch[SCRATCH_STATIC_DRAW_SUM]);
  let prefer_unified = comp_pool_count_const() > 1u && known_cost > 0u &&
    atomicLoad(&scratch[SCRATCH_STATIC_DRAW_UNKNOWN]) == 0u && static_draw_sum <= 256u && static_draw_sum <= 12u * known_cost;
  // Priority Tier 2 (after root/coarse static misses): cached-static dynamic-only overlay refreshes.
  // High-cost cached pages preserve immutable static; low-cost or formerly unified pages rebuild exactly.
  if (work_idx >= coarse_total && work_idx < before_fine) {
    let entry = atomicLoad(&scratch[SCRATCH_DYN_ONLY_BASE + (work_idx - coarse_total)]);
    let coords = decode_entry_coords(entry);
    let face = coords.x;
    let mip = coords.y;
    let px = coords.z;
    let py = coords.w;
    let proj = face_projections[face];
    let pe = page_table[entry];
    let local_slot = pe.slot_and_flags & 0xffffu;
    if (local_slot >= slot_count) {
      return;
    }
    let old_meta = meta_table[local_slot];
    var comp_p1 = old_meta.reserved0;
    if (comp_p1 != 0u) {
      let cs = comp_p1 - 1u;
      if (!(cs < slot_count && cs != local_slot &&
          (meta_table[cs].flags & (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_COMPOSITE_SLOT)) ==
            (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_COMPOSITE_SLOT) &&
          meta_table[cs].reserved0 == local_slot &&
          meta_table[cs].virtual_entry == entry)) {
        comp_p1 = 0u;
        meta_table[local_slot].reserved0 = 0u;
      } else {
        meta_table[cs].last_visited = frame_serial;
      }
    }
    let cached_static = (old_meta.flags & LOCAL_VSM_FLAG_STATIC_CACHED) != 0u;
    let full_rebuild = prefer_unified || !cached_static;
    if (full_rebuild) {
      free_paired_comp_slot(local_slot, comp_p1);
      meta_table[local_slot].reserved0 = 0u;
      comp_p1 = 0u;
      atomicStore(&dirty_face_mask[max(STATIC_COST_BASE, DIRTY_FACE_NEXT_BASE + constants.atlas_and_frame.z) + local_slot], select(0u, 1u, comp_pool_count_const() > 1u));
    }
    let clean_flags = LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID | select(0u, LOCAL_VSM_FLAG_STATIC_CACHED, comp_pool_count_const() > 0u && !prefer_unified);
    page_table[entry] = LocalVsmPageEntry(
      (local_slot & 0xffffu) | ((clean_flags & 0xffu) << 16u) | ((mip & 0xffu) << 24u),
      proj.face_info.z ^ proj.face_info.w
    );
    meta_table[local_slot].flags = clean_flags;
    meta_table[local_slot].last_visited = frame_serial;
    meta_table[local_slot].static_version = proj.face_info.w;

    let slot_xy = slot_to_atlas_xy(local_slot);
    let work_flags = clean_flags | select(LOCAL_VSM_FLAG_DYNAMIC_ONLY, select(0u, LOCAL_VSM_WORK_UNIFIED | LOCAL_VSM_WORK_COST_UNIFIED, prefer_unified), full_rebuild);
    if (full_rebuild) {
      sampling_descriptors[entry] = local_vsm_pack_descriptor(slot_xy.x, slot_xy.y, mip, LOCAL_VSM_DESC_VALID);
      atomicAdd(&dirty_pages.static_dirty_count, 1u);
      atomicAdd(&diagnostics[3], 1u);
    } else {
      atomicAdd(&dirty_pages.dynamic_only_count, 1u);
      atomicAdd(&diagnostics[4], 1u);
    }
    let dirty_idx = atomicAdd(&dirty_pages.dirty_count, 1u);
    atomicAdd(&diagnostics[2], 1u);
    if (dirty_idx < constants.atlas_and_frame.z) {
      dirty_pages.works[dirty_idx] = LocalVsmDirtyWork(
        face,
        mip,
        (px & 0xffffu) | ((py & 0xffffu) << 16u),
        (slot_xy.x & 0xffffu) | ((slot_xy.y & 0xffffu) << 16u),
        (local_slot & 0xffffu) | ((comp_p1 & 0xffffu) << 16u),
        entry,
        work_flags,
        proj.face_info.z
      );
      link_dirty_work(dirty_idx, face, entry);
    }
    return;
  }

  // Static miss allocation (Tier 0 root, Tier 1 coarse, Tier 3 fine)
  let free_count = min(atomicLoad(&scratch[1]), 16384u);
  let stale_count = min(atomicLoad(&scratch[2]), 16384u);
  let warm_count = min(atomicLoad(&scratch[4]), 16384u);
  let static_ordinal = select(work_idx, work_idx - dyn_only_count, work_idx >= before_fine);
  let is_coarse_miss = work_idx < coarse_total;
  let usable_slots = free_count + stale_count + select(0u, warm_count, is_coarse_miss);

  if (static_ordinal >= usable_slots) {
    atomicAdd(&dirty_pages.overflow_count, 1u);
    atomicAdd(&diagnostics[6], 1u);
    return;
  }

  var local_slot: u32;
  var evicted = false;
  if (static_ordinal < free_count) {
    local_slot = atomicLoad(&scratch[SCRATCH_FREE_BASE + static_ordinal]);
  } else if (static_ordinal < free_count + stale_count) {
    local_slot = atomicLoad(&scratch[SCRATCH_LRU_BASE + (static_ordinal - free_count)]);
    evicted = true;
  } else {
    local_slot = atomicLoad(&scratch[SCRATCH_WARM_LRU_BASE + (static_ordinal - free_count - stale_count)]);
    evicted = true;
  }

  var entry: u32;
  if (work_idx < root_count) {
    entry = atomicLoad(&scratch[SCRATCH_ROOT_BASE + work_idx * 2u]);
  } else if (work_idx < coarse_total) {
    entry = atomicLoad(&scratch[SCRATCH_COARSE_BASE + (work_idx - root_count) * 2u]);
  } else {
    entry = atomicLoad(&scratch[SCRATCH_MISS_BASE + (work_idx - before_fine) * 2u]);
  }
  let coords = decode_entry_coords(entry);
  let face = coords.x;
  let mip = coords.y;
  let px = coords.z;
  let py = coords.w;
  let proj = face_projections[face];

  if (evicted) {
    let old_meta = meta_table[local_slot];
    if ((old_meta.flags & LOCAL_VSM_FLAG_COMPOSITE_SLOT) != 0u) {
      detach_composite_slot(local_slot);
      atomicAdd(&diagnostics[5], 1u);
    } else if ((old_meta.flags & LOCAL_VSM_FLAG_ALLOCATED) != 0u) {
      free_paired_comp_slot(local_slot, old_meta.reserved0);
      let old_entry = old_meta.virtual_entry;
      if (old_entry < LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_STRIDE && old_entry != entry) {
        page_table[old_entry] = LocalVsmPageEntry(0u, 0u);
        sampling_descriptors[old_entry] = 0u;
      }
      atomicAdd(&diagnostics[5], 1u);
    }
  }

  let slot_xy = slot_to_atlas_xy(local_slot);
  // With overlay disabled the static draw bins include dynamic casters; that
  // unified depth is valid but never an immutable static-cache product.
  let new_flags = LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID |
    select(0u, LOCAL_VSM_FLAG_STATIC_CACHED, comp_pool_count_const() > 0u && !prefer_unified);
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
  sampling_descriptors[entry] = local_vsm_pack_descriptor(slot_xy.x, slot_xy.y, mip, LOCAL_VSM_DESC_VALID);
  atomicStore(&dirty_face_mask[max(STATIC_COST_BASE, DIRTY_FACE_NEXT_BASE + constants.atlas_and_frame.z) + local_slot], select(0u, 1u, comp_pool_count_const() > 1u));

  let dirty_idx = atomicAdd(&dirty_pages.dirty_count, 1u);
  atomicAdd(&dirty_pages.static_dirty_count, 1u);
  atomicAdd(&diagnostics[2], 1u);
  atomicAdd(&diagnostics[3], 1u);

  if (dirty_idx < constants.atlas_and_frame.z) {
    dirty_pages.works[dirty_idx] = LocalVsmDirtyWork(
      face,
      mip,
      (px & 0xffffu) | ((py & 0xffffu) << 16u),
      (slot_xy.x & 0xffffu) | ((slot_xy.y & 0xffffu) << 16u),
      local_slot & 0xffffu,
      entry,
      new_flags | select(0u, LOCAL_VSM_WORK_UNIFIED | LOCAL_VSM_WORK_COST_UNIFIED, prefer_unified),
      proj.face_info.z
    );
    link_dirty_work(dirty_idx, face, entry);
  }
}

@compute @workgroup_size(1)
fn finalize_indirect() {
  let dirty_count = min(atomicLoad(&dirty_pages.dirty_count), constants.atlas_and_frame.z);
  let static_dirty = atomicLoad(&dirty_pages.static_dirty_count);
  let total_requested = atomicLoad(&scratch[5]) + atomicLoad(&scratch[3]) + atomicLoad(&scratch[6]) + atomicLoad(&scratch[0]);
  if (total_requested > dirty_count) {
    let overflow = total_requested - dirty_count;
    atomicStore(&dirty_pages.overflow_count, overflow);
    atomicStore(&diagnostics[6], overflow);
  }
  // Slot 0 (offset 0): Static clear pass drawIndirect (0 instances when static_dirty == 0!).
  atomicStore(&indirect_args[0], 6u);
  atomicStore(&indirect_args[1], select(0u, dirty_count, static_dirty > 0u));
  atomicStore(&indirect_args[2], 0u);
  atomicStore(&indirect_args[3], 0u);

  // Slots 1..3 (offsets 16, 32, 48): Static Back, None, Masked raster drawIndirect.
  atomicStore(&indirect_args[4], 384u);
  atomicStore(&indirect_args[5], 0u);
  atomicStore(&indirect_args[6], 0u);
  atomicStore(&indirect_args[7], 0u);

  atomicStore(&indirect_args[8], 384u);
  atomicStore(&indirect_args[9], 0u);
  atomicStore(&indirect_args[10], 0u);
  atomicStore(&indirect_args[11], 0u);

  atomicStore(&indirect_args[12], 384u);
  atomicStore(&indirect_args[13], 0u);
  atomicStore(&indirect_args[14], 0u);
  atomicStore(&indirect_args[15], 0u);

  // Slot 4 (offset 64): Dynamic scratch-to-composite flush quad drawIndirect.
  atomicStore(&indirect_args[16], 6u);
  atomicStore(&indirect_args[17], 0u);
  atomicStore(&indirect_args[18], 0u);
  atomicStore(&indirect_args[19], 0u);

  // Slots 5..7 (offsets 80, 96, 112): Dynamic Back, None, Masked raster drawIndirect.
  atomicStore(&indirect_args[20], 384u);
  atomicStore(&indirect_args[21], 0u);
  atomicStore(&indirect_args[22], 0u);
  atomicStore(&indirect_args[23], 0u);

  atomicStore(&indirect_args[24], 384u);
  atomicStore(&indirect_args[25], 0u);
  atomicStore(&indirect_args[26], 0u);
  atomicStore(&indirect_args[27], 0u);

  atomicStore(&indirect_args[28], 384u);
  atomicStore(&indirect_args[29], 0u);
  atomicStore(&indirect_args[30], 0u);
  atomicStore(&indirect_args[31], 0u);

  // Slot 8 (offset 128): copy_static_to_scratch dispatchWorkgroupsIndirect (x = dyn_active_count, y = ceil(stride/16), 1).
  atomicStore(&indirect_args[32], 0u);
  atomicStore(&indirect_args[33], (LOCAL_VSM_SLOT_STRIDE + 15u) / 16u);
  atomicStore(&indirect_args[34], 1u);
  atomicStore(&indirect_args[35], 0u);
}

// Resets per-batch raster indirect counts & promotes batch_dyn_mask into seeded_mask between waves (batch > 0).
@compute @workgroup_size(32)
fn reset_batch_state(@builtin(local_invocation_index) lane: u32) {
  let prev_batch = atomicExchange(&dirty_face_mask[OVERLAY_BATCH_MASK_BASE + lane], 0u);
  if (prev_batch != 0u) {
    atomicOr(&dirty_face_mask[OVERLAY_SEEDED_MASK_BASE + lane], prev_batch);
  }
  if (lane == 0u) {
    atomicStore(&dirty_face_mask[OVERLAY_BATCH_ACTIVE_COUNT], 0u);
    atomicStore(&indirect_args[5], 0u);
    atomicStore(&indirect_args[9], 0u);
    atomicStore(&indirect_args[13], 0u);
    atomicStore(&indirect_args[17], 0u);
    atomicStore(&indirect_args[21], 0u);
    atomicStore(&indirect_args[25], 0u);
    atomicStore(&indirect_args[29], 0u);
    atomicStore(&indirect_args[32], 0u);
  }
}

var<workgroup> wg_need_overlay: atomic<u32>;
var<workgroup> wg_run_overlay: u32;
var<workgroup> wg_need_scan: atomic<u32>;
var<workgroup> wg_run_scan: u32;

// A new dynamic-hit page which cannot enter this command's bounded overlay
// set still has all current static depth in its original slot. The actual
// dynamic draw uses the original slot, never a skipped / old composite.
// This must be sticky across geometry batches and removes immutable-cache
// eligibility so the next old/new swept damage triggers exact full redraw.
fn qualify_unified_work(i: u32, static_slot: u32, comp_p1: u32) {
  let work = dirty_pages.works[i];
  if (comp_p1 != 0u) {
    free_paired_comp_slot(static_slot, comp_p1);
  }
  meta_table[static_slot].reserved0 = 0u;
  meta_table[static_slot].flags &= ~LOCAL_VSM_FLAG_STATIC_CACHED;
  let pe = page_table[work.virtual_entry];
  page_table[work.virtual_entry].slot_and_flags = pe.slot_and_flags & ~(LOCAL_VSM_FLAG_STATIC_CACHED << 16u);
  dirty_pages.works[i].local_slot = static_slot;
  dirty_pages.works[i].flags = (work.flags & ~LOCAL_VSM_FLAG_STATIC_CACHED) | LOCAL_VSM_WORK_UNIFIED;
  let xy = slot_to_atlas_xy(static_slot);
  sampling_descriptors[work.virtual_entry] =
    local_vsm_pack_descriptor(xy.x, xy.y, work.mip, LOCAL_VSM_DESC_VALID);
}

// Runs right after cull_and_bin in the same compute pass: allocates sparse composite slots on demand
// from the unified physical pool ONLY for dirty pages actually hit by >= 1 dynamic caster (0 slots
// reserved on static frames!), skips meta_table scan when all active pages already own paired slots,
// publishes descriptors, and populates copy/flush indirect args.
@compute @workgroup_size(64)
fn prepare_dynamic_overlay(@builtin(local_invocation_index) lane: u32) {
  let dirty_count = min(min(atomicLoad(&dirty_pages.dirty_count), constants.atlas_and_frame.z), 1024u);
  let comp_cap = comp_pool_count_const();
  let slot_count = constants.atlas_and_frame.z;
  let frame_serial = constants.atlas_and_frame.w;
  if (lane == 0u) {
    atomicStore(&wg_need_overlay, 0u);
    atomicStore(&wg_need_scan, 0u);
    atomicStore(&dirty_face_mask[OVERLAY_FREE_COMP_COUNT], 0u);
    atomicStore(&dirty_face_mask[OVERLAY_LRU_COMP_COUNT], 0u);
    atomicStore(&dirty_face_mask[OVERLAY_COMP_CURSOR], 0u);
  }
  workgroupBarrier();

  if (lane < 32u && dirty_count > 0u && comp_cap > 0u) {
    let bm = atomicLoad(&dirty_face_mask[OVERLAY_BATCH_MASK_BASE + lane]);
    let fm = atomicLoad(&dirty_face_mask[OVERLAY_FRAME_MASK_BASE + lane]);
    let sm = atomicLoad(&dirty_face_mask[OVERLAY_SEEDED_MASK_BASE + lane]);
    var active_bits = bm | (fm & sm);
    if (active_bits != 0u) {
      atomicStore(&wg_need_overlay, 1u);
      while (active_bits != 0u) {
        let b = countTrailingZeros(active_bits);
        active_bits &= ~(1u << b);
        let idx = lane * 32u + b;
        if (idx >= dirty_count) {
          break;
        }
        let w = dirty_pages.works[idx];
        if ((w.flags & LOCAL_VSM_WORK_UNIFIED) != 0u) {
          continue;
        }
        let s_slot = w.local_slot & 0xffffu;
        var cp1 = w.local_slot >> 16u;
        if (cp1 == 0u && s_slot < slot_count) {
          let ex = meta_table[s_slot].reserved0;
          if (ex != 0u) {
            let cs = ex - 1u;
            if (cs < slot_count && cs != s_slot && (meta_table[cs].flags & LOCAL_VSM_FLAG_COMPOSITE_SLOT) != 0u && meta_table[cs].reserved0 == s_slot) {
              cp1 = ex;
            }
          }
        }
        if (cp1 == 0u) {
          atomicStore(&wg_need_scan, 1u);
        }
      }
    }
  }
  workgroupBarrier();

  if (lane == 0u) {
    wg_run_overlay = atomicLoad(&wg_need_overlay);
    wg_run_scan = atomicLoad(&wg_need_scan);
  }
  let run_overlay = workgroupUniformLoad(&wg_run_overlay);
  if (run_overlay == 0u) {
    if (lane == 0u) {
      atomicStore(&dirty_face_mask[OVERLAY_BATCH_ACTIVE_COUNT], 0u);
      atomicStore(&indirect_args[17], 0u);
      atomicStore(&indirect_args[32], 0u);
    }
    return;
  }

  let run_scan = workgroupUniformLoad(&wg_run_scan);
  if (run_scan != 0u) {
    for (var s = lane; s < slot_count; s += 64u) {
      let sm = meta_table[s];
      if ((sm.flags & LOCAL_VSM_FLAG_ALLOCATED) == 0u) {
        let idx = atomicAdd(&dirty_face_mask[OVERLAY_FREE_COMP_COUNT], 1u);
        if (idx < 1024u) {
          atomicStore(&dirty_face_mask[OVERLAY_FREE_COMP_BASE + idx], s);
        }
      } else if (sm.last_visited != frame_serial) {
        let age = frame_serial - sm.last_visited;
        if (age >= 2u) {
          let idx = atomicAdd(&dirty_face_mask[OVERLAY_LRU_COMP_COUNT], 1u);
          if (idx < 1024u) {
            atomicStore(&dirty_face_mask[OVERLAY_LRU_COMP_BASE + idx], s);
          }
        }
      }
    }
  }
  workgroupBarrier();

  if (lane != 0u) {
    return;
  }

  let free_comp = min(atomicLoad(&dirty_face_mask[OVERLAY_FREE_COMP_COUNT]), 1024u);
  let lru_comp = min(atomicLoad(&dirty_face_mask[OVERLAY_LRU_COMP_COUNT]), 1024u);
  let total_avail_comp = free_comp + lru_comp;
  var cursor = 0u;
  var active_count = 0u;
  let mask_words = min((dirty_count + 31u) >> 5u, 32u);

  // Previously seeded overlay pages own current-frame dynamic contributions.
  // Never evict/demote them, even if a later geometry batch brings more pages.
  // Reserve their bounded scratch eligibility before admitting new pages.
  var seeded_pairs = 0u;
  for (var w_idx = 0u; w_idx < mask_words; w_idx++) {
    var seeded = atomicLoad(&dirty_face_mask[OVERLAY_SEEDED_MASK_BASE + w_idx]);
    while (seeded != 0u) {
      let b = countTrailingZeros(seeded);
      seeded &= ~(1u << b);
      let i = w_idx * 32u + b;
      if (i >= dirty_count) {
        break;
      }
      let work = dirty_pages.works[i];
      if ((work.flags & LOCAL_VSM_WORK_UNIFIED) == 0u && (work.local_slot >> 16u) != 0u) {
        seeded_pairs += 1u;
      }
    }
  }
  var new_pairs = 0u;
  let new_pair_budget = comp_cap - min(comp_cap, seeded_pairs);

  for (var w_idx = 0u; w_idx < mask_words; w_idx++) {
    let bm = atomicLoad(&dirty_face_mask[OVERLAY_BATCH_MASK_BASE + w_idx]);
    let fm = atomicLoad(&dirty_face_mask[OVERLAY_FRAME_MASK_BASE + w_idx]);
    let sm = atomicLoad(&dirty_face_mask[OVERLAY_SEEDED_MASK_BASE + w_idx]);
    var word = bm | (fm & sm);
    while (word != 0u) {
      let b = countTrailingZeros(word);
      word &= ~(1u << b);
      let i = w_idx * 32u + b;
      if (i >= dirty_count) {
        break;
      }
      let bit = 1u << b;
      let in_batch = (bm & bit) != 0u;
      let was_seeded = (sm & bit) != 0u;
      let work = dirty_pages.works[i];
      if ((work.flags & LOCAL_VSM_WORK_UNIFIED) != 0u) {
        continue;
      }
      let is_dyn_only = (work.flags & LOCAL_VSM_FLAG_DYNAMIC_ONLY) != 0u;
      if (!in_batch && is_dyn_only) {
        continue;
      }
      let static_slot = work.local_slot & 0xffffu;
      var comp_p1 = work.local_slot >> 16u;
      if (comp_p1 == 0u) {
        let existing = meta_table[static_slot].reserved0;
        if (existing != 0u) {
          let cs = existing - 1u;
          if (
            cs < slot_count &&
            cs != static_slot &&
            (meta_table[cs].flags & LOCAL_VSM_FLAG_COMPOSITE_SLOT) != 0u &&
            meta_table[cs].reserved0 == static_slot
          ) {
            comp_p1 = existing;
            meta_table[cs].last_visited = frame_serial;
          }
        }
      }
      if (!was_seeded && new_pairs >= new_pair_budget) {
        // This page cannot contain a previous batch's current-frame dynamic
        // depth. The original slot is still exact static depth, so draw all
        // current dynamic items there and revoke static-cache eligibility.
        qualify_unified_work(i, static_slot, comp_p1);
        continue;
      }
      if (comp_p1 == 0u) {
        while (cursor < total_avail_comp) {
          var cs: u32;
          var from_lru = false;
          if (cursor < free_comp) {
            cs = atomicLoad(&dirty_face_mask[OVERLAY_FREE_COMP_BASE + cursor]);
          } else {
            cs = atomicLoad(&dirty_face_mask[OVERLAY_LRU_COMP_BASE + (cursor - free_comp)]);
            from_lru = true;
          }
          cursor += 1u;
          if (cs >= slot_count || cs == static_slot) {
            continue;
          }
          let old_m = meta_table[cs];
          if ((old_m.flags & LOCAL_VSM_FLAG_ALLOCATED) != 0u && old_m.last_visited == frame_serial) {
            continue;
          }
          if (from_lru && (old_m.flags & LOCAL_VSM_FLAG_ALLOCATED) != 0u) {
            if ((old_m.flags & LOCAL_VSM_FLAG_COMPOSITE_SLOT) != 0u) {
              let old_static = old_m.reserved0;
              let old_entry = old_m.virtual_entry;
              detach_composite_slot(cs);
              if (old_static < slot_count && old_entry < LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_STRIDE) {
                meta_table[old_static].flags |= LOCAL_VSM_FLAG_DIRTY | LOCAL_VSM_FLAG_DYNAMIC_ONLY;
                let ope = page_table[old_entry];
                if ((ope.slot_and_flags & 0xffffu) == old_static) {
                  let next_f = ((ope.slot_and_flags >> 16u) & 0xffu) | LOCAL_VSM_FLAG_DIRTY | LOCAL_VSM_FLAG_DYNAMIC_ONLY;
                  page_table[old_entry].slot_and_flags =
                    (old_static & 0xffffu) | ((next_f & 0xffu) << 16u) | (ope.slot_and_flags & 0xff000000u);
                }
              }
            } else {
              free_paired_comp_slot(cs, old_m.reserved0);
              let old_entry = old_m.virtual_entry;
              if (old_entry < LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_STRIDE && old_entry != work.virtual_entry) {
                page_table[old_entry] = LocalVsmPageEntry(0u, 0u);
                sampling_descriptors[old_entry] = 0u;
              }
            }
            atomicAdd(&diagnostics[5], 1u);
          }
          comp_p1 = cs + 1u;
          meta_table[cs] = LocalVsmMetaEntry(
            work.virtual_entry,
            meta_table[static_slot].face_and_mip,
            frame_serial,
            LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID | LOCAL_VSM_FLAG_COMPOSITE_SLOT,
            work.transform_gen,
            meta_table[static_slot].static_version,
            static_slot,
            0u
          );
          meta_table[static_slot].reserved0 = comp_p1;
          break;
        }
        if (comp_p1 == 0u) {
          // Physical composite pool exhausted. Exact original-slot merge is
          // still available; no false VALID cached-static-only descriptor.
          // A seeded work has a protected live pair, so cannot enter here.
          // If its internal identity is broken, explicitly fail qualification;
          // do not claim the original slot has previous-batch dynamic depth.
          if (was_seeded) {
            atomicAdd(&diagnostics[6], 1u);
            sampling_descriptors[work.virtual_entry] = 0u;
            continue;
          }
          qualify_unified_work(i, static_slot, 0u);
          continue;
        }
      }
      if (!was_seeded) {
        new_pairs += 1u;
      }
      if (comp_p1 != 0u && active_count < comp_cap) {
        let cs = comp_p1 - 1u;
        let comp_xy = slot_to_atlas_xy(cs);
        dirty_pages.works[i].local_slot = (static_slot & 0xffffu) | ((comp_p1 & 0xffffu) << 16u);
        sampling_descriptors[work.virtual_entry] =
          local_vsm_pack_descriptor(comp_xy.x, comp_xy.y, work.mip, LOCAL_VSM_DESC_VALID);
        atomicStore(&dirty_face_mask[OVERLAY_ACTIVE_LIST_BASE + active_count], i);
        active_count += 1u;
      } else {
        // With valid producer work the sticky seeded/new budget proves this
        // branch unreachable. Never publish a skipped composite as VALID.
        atomicAdd(&diagnostics[6], 1u);
        sampling_descriptors[work.virtual_entry] = 0u;
      }
    }
  }

  atomicStore(&dirty_face_mask[OVERLAY_COMP_CURSOR], cursor);
  atomicStore(&dirty_face_mask[OVERLAY_BATCH_ACTIVE_COUNT], active_count);
  atomicStore(&indirect_args[17], active_count);
  atomicStore(&indirect_args[32], active_count);
}

// Runs once after all selectBatches() waves finish: frees paired composite slots on vacated or
// pure-static pages (frame_dyn_mask bit == 0) and reverts descriptors back to immutable static slots!
@compute @workgroup_size(64)
fn finalize_dynamic_overlay(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let dirty_count = min(min(atomicLoad(&dirty_pages.dirty_count), constants.atlas_and_frame.z), 1024u);
  if (i >= dirty_count || comp_pool_count_const() == 0u) {
    return;
  }
  let in_frame = (atomicLoad(&dirty_face_mask[OVERLAY_FRAME_MASK_BASE + (i >> 5u)]) & (1u << (i & 31u))) != 0u;
  if (in_frame) {
    return;
  }
  let work = dirty_pages.works[i];
  let static_slot = work.local_slot & 0xffffu;
  if (static_slot >= constants.atlas_and_frame.z) {
    return;
  }
  let comp_p1 = meta_table[static_slot].reserved0;
  if (comp_p1 != 0u) {
    free_paired_comp_slot(static_slot, comp_p1);
    meta_table[static_slot].reserved0 = 0u;
  }
  let sx = work.slot_xy & 0xffffu;
  let sy = work.slot_xy >> 16u;
  sampling_descriptors[work.virtual_entry] =
    local_vsm_pack_descriptor(sx, sy, work.mip, LOCAL_VSM_DESC_VALID);
}

fn reject_dirty_work(i: u32) {
  if (i >= min(atomicLoad(&dirty_pages.dirty_count), constants.atlas_and_frame.z)) { return; }
  let work = dirty_pages.works[i];
  let slot = work.local_slot & 0xffffu;
  let entry = work.virtual_entry;
  if (slot < constants.atlas_and_frame.z && meta_table[slot].virtual_entry == entry) {
    // Full retry, not an allegedly completed static backing.
    let dirty_flags = (meta_table[slot].flags | LOCAL_VSM_FLAG_DIRTY | REBUILD_IN_PLACE) & ~(LOCAL_VSM_FLAG_STATIC_CACHED | LOCAL_VSM_FLAG_DYNAMIC_ONLY);
    meta_table[slot].flags = dirty_flags;
    page_table[entry].slot_and_flags = (page_table[entry].slot_and_flags & 0xff00ffffu) | ((dirty_flags & 0xffu) << 16u);
    sampling_descriptors[entry] = 0u;
  }
}
@compute @workgroup_size(64)
fn reject_overflowed_dirty(@builtin(global_invocation_id) gid: vec3u) {
  if (atomicLoad(&diagnostics[14]) != 0u) { reject_dirty_work(gid.x); }
}
@compute @workgroup_size(64)
fn reject_unprepared_masked_dirty(@builtin(global_invocation_id) gid: vec3u) {
  if (atomicLoad(&diagnostics[10]) != 0u) { reject_dirty_work(gid.x); }
}
// Current demand receipt is generated after all raster/overlay waves. It is
// neither an allocation count nor a CPU stability timer. Missing/invalid
// requests remain explicit rather than turning a stale slot into a hit.
@compute @workgroup_size(64)
fn qualify_current_demand(@builtin(global_invocation_id) gid: vec3u) {
  let word = gid.x;
  if (word >= constants.viewport_and_lights.w * LOCAL_VSM_FACE_BITSET_WORDS) { return; }
  var bits = requested_bits[word];
  while (bits != 0u) {
    let bit = countTrailingZeros(bits);
    bits &= ~(1u << bit);
    let entry = word * 32u + bit;
    let face = entry / LOCAL_VSM_FACE_STRIDE;
    if (entry % LOCAL_VSM_FACE_STRIDE >= LOCAL_VSM_ENTRIES_PER_FACE || face >= constants.viewport_and_lights.w) { continue; }
    let pe = page_table[entry];
    let slot = pe.slot_and_flags & 0xffffu;
    let proj = face_projections[face];
    let desc = sampling_descriptors[entry];
    var qualified = false;
    if (slot < constants.atlas_and_frame.z) {
      let m = meta_table[slot];
      let mip = decode_entry_coords(entry).y;
      if (m.virtual_entry == entry && m.transform_gen == proj.face_info.z && m.static_version == proj.face_info.w &&
          (m.flags & (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID | LOCAL_VSM_FLAG_DIRTY | LOCAL_VSM_FLAG_COMPOSITE_SLOT)) == (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_VALID)) {
        let xy = slot_to_atlas_xy(slot);
        qualified = desc == local_vsm_pack_descriptor(xy.x, xy.y, mip, LOCAL_VSM_DESC_VALID);
        if (m.reserved0 != 0u && m.reserved0 - 1u < constants.atlas_and_frame.z) {
          let cs = m.reserved0 - 1u;
          let c = meta_table[cs];
          let cxy = slot_to_atlas_xy(cs);
          // A paired current composite is the only qualified sampling product.
          qualified = c.virtual_entry == entry && c.reserved0 == slot && cs != slot &&
            (c.flags & (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_COMPOSITE_SLOT)) == (LOCAL_VSM_FLAG_ALLOCATED | LOCAL_VSM_FLAG_COMPOSITE_SLOT) &&
            desc == local_vsm_pack_descriptor(cxy.x, cxy.y, mip, LOCAL_VSM_DESC_VALID);
        }
      }
    }
    if (qualified) { atomicAdd(&diagnostics[12], 1u); }
    else {
      sampling_descriptors[entry] = 0u; atomicAdd(&diagnostics[13], 1u);
      // A clean metadata slot whose complete producer failed must not become
      // a perpetual cache hit. Keep only its actual physical owner and force
      // a full redraw in place on the next real request, even with no overlay.
      if(slot<constants.atlas_and_frame.z && (pe.slot_and_flags & (LOCAL_VSM_FLAG_ALLOCATED<<16u))!=0u &&
          meta_table[slot].virtual_entry==entry && (meta_table[slot].flags & (LOCAL_VSM_FLAG_ALLOCATED|LOCAL_VSM_FLAG_COMPOSITE_SLOT))==LOCAL_VSM_FLAG_ALLOCATED){
        let retry=(meta_table[slot].flags|LOCAL_VSM_FLAG_DIRTY|REBUILD_IN_PLACE)&~(LOCAL_VSM_FLAG_STATIC_CACHED|LOCAL_VSM_FLAG_DYNAMIC_ONLY);
        meta_table[slot].flags=retry;
        page_table[entry].slot_and_flags=(pe.slot_and_flags&0xff00ffffu)|((retry&0xffu)<<16u);
      }
    }
  }
  if (word == 0u) { atomicStore(&diagnostics[15], constants.atlas_and_frame.w); }
}
`;
