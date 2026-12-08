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
import { LOCAL_VSM_ABI_WGSL } from "../../gpu/GpuLocalVsmAbi.js";

export const VSM_LOCAL_ALLOCATE_WGSL = /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,
  viewport_and_lights: vec4u, // width, height, lightCount, faceCount
  atlas_and_frame: vec4u,     // atlasPagesPerAxis, localSlotBase, localSlotCount, frameSerial
  partition_and_flags: vec4u, // atlasDimension, staticSceneVersion, dirtyBudget, flags
}

struct DirtyPagesBuffer {
  dirty_count: atomic<u32>,
  static_dirty_count: atomic<u32>,
  dynamic_only_count: atomic<u32>,
  overflow_count: atomic<u32>,
  works: array<LocalVsmDirtyWork>,
}

// Reuses draw_items buffer during allocation as transient miss queues & free-slot list:
//   [0] = fine_miss_count, [1] = free_count, [2] = lru_count, [3] = coarse_miss_count (mip >= 3)
//   [4 .. 65536): fine miss records (entry, priority), max 32766 entries
//   [65536 .. 131072): coarse fallback miss records (mip 3/4, allocated strictly FIRST so no light leaks!)
//   [131072 ..]: free slot indices + lru slot indices
const SCRATCH_MISS_BASE: u32 = 4u;
const SCRATCH_COARSE_BASE: u32 = 65536u;
const SCRATCH_FREE_BASE: u32 = 131072u;
const SCRATCH_LRU_BASE: u32 = 147456u;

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
  if (i < 4u) {
    atomicStore(&scratch[i], 0u);
  }
  if (i == 0u) {
    atomicStore(&dirty_pages.dirty_count, 0u);
    atomicStore(&dirty_pages.static_dirty_count, 0u);
    atomicStore(&dirty_pages.dynamic_only_count, 0u);
    atomicStore(&dirty_pages.overflow_count, 0u);
    atomicStore(&dirty_face_mask[0], 0u);
  }
  if (i < LOCAL_VSM_MAX_FACES) {
    atomicStore(&dirty_face_mask[DIRTY_FACE_HEAD_BASE + i], 0xffffffffu);
  }
  let mask_words = face_count * LOCAL_VSM_FACE_BITSET_WORDS;
  if (i < mask_words) {
    atomicStore(&dirty_face_mask[DIRTY_FACE_BITSET_BASE + i], 0u);
  }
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
    stale =
      proj.face_info.z != slot_meta.transform_gen ||
      proj.face_info.w != slot_meta.static_version;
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
      // Route coarse fallback mips (mip 3/4: local_idx >= 1344) into the priority-0 queue so
      // every visible local light gets shadow coverage before fine mip-0 pages consume the 256 slots.
      if (local_idx >= 1344u) {
        let c_idx = atomicAdd(&scratch[3], 1u);
        if (c_idx < 32768u) {
          atomicStore(&scratch[SCRATCH_COARSE_BASE + c_idx * 2u], entry);
          atomicStore(&scratch[SCRATCH_COARSE_BASE + c_idx * 2u + 1u], prio);
        }
      } else {
        let miss_idx = atomicAdd(&scratch[0], 1u);
        if (miss_idx < 32766u) {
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
    let idx = atomicAdd(&scratch[2], 1u);
    if (idx < 16384u) {
      atomicStore(&scratch[SCRATCH_LRU_BASE + idx], local_slot);
    }
  }
}

@compute @workgroup_size(64)
fn allocate_and_emit_dirty(@builtin(global_invocation_id) gid: vec3u) {
  let miss_idx = gid.x;
  let coarse_count = min(atomicLoad(&scratch[3]), 32768u);
  let fine_count = min(atomicLoad(&scratch[0]), 32766u);
  let miss_count = coarse_count + fine_count;
  if (miss_idx >= miss_count) {
    return;
  }
  let free_count = min(atomicLoad(&scratch[1]), 16384u);
  let lru_count = min(atomicLoad(&scratch[2]), 16384u);
  let dirty_budget = min(constants.partition_and_flags.z, constants.atlas_and_frame.z);

  if (miss_idx >= free_count + lru_count || miss_idx >= dirty_budget) {
    atomicAdd(&dirty_pages.overflow_count, 1u);
    atomicAdd(&diagnostics[6], 1u);
    return;
  }

  var local_slot: u32;
  var evicted = false;
  if (miss_idx < free_count) {
    local_slot = atomicLoad(&scratch[SCRATCH_FREE_BASE + miss_idx]);
  } else {
    local_slot = atomicLoad(&scratch[SCRATCH_LRU_BASE + (miss_idx - free_count)]);
    evicted = true;
  }

  let entry = select(
    atomicLoad(&scratch[SCRATCH_MISS_BASE + (miss_idx - coarse_count) * 2u]),
    atomicLoad(&scratch[SCRATCH_COARSE_BASE + miss_idx * 2u]),
    miss_idx < coarse_count
  );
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
  let miss_count = atomicLoad(&scratch[0]);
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
