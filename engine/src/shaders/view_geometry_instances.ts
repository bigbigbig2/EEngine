import { FINAL_PIXEL_DIRECTORY_WGSL } from "../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { nativePublicationAccessors } from "../gpu/NativePublicationAbi.js";

/**
 * Delta-driven temporal identity revision stamper (R2.04).
 * World `EEngineFrameInstanceRecord` (64 B) and `EEngineWorldInstanceBounds` (64 B) are now
 * published once per world-change InstanceDelta in `GpuScene.syncDerivedInstances()`.
 * This lean compute kernel runs ONLY on the Main Opaque view when `temporalRevs` is active,
 * stamping ONLY the changed physical slots since the target ping-pong half's last sync
 * (0 dispatches on static frames; 1 workgroup for small rigid-motion deltas).
 */
export const VIEW_GEOMETRY_INSTANCE_REVS_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}

// x=slotCount, y=slotListOffset (u32 index into slots), z=revCap, w=currRevBase
@group(0) @binding(0) var<uniform> settings: vec4u;
@group(0) @binding(1) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> slots: array<u32>;
@group(0) @binding(3) var<storage, read> materials: array<u32>;
@group(0) @binding(4) var<storage, read_write> rev_table: array<vec4u>;
${nativePublicationAccessors("materials")}

fn rev_hash(value: u32, word: u32) -> u32 {
  return (value ^ word) * 16777619u;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u) {
  let at = id.x + id.y * grid.x * 64u;
  if (at >= settings.x || settings.z == 0u) {
    return;
  }
  let slot_idx = settings.y + at;
  if (slot_idx >= arrayLength(&slots)) {
    return;
  }
  let slot = slots[slot_idx];
  if (slot >= arrayLength(&source) || slot >= settings.z || settings.w + slot >= arrayLength(&rev_table)) {
    return;
  }
  let instance = source[slot];
  let motion_valid = (instance.motion_flags & ${GPU_INSTANCE_FLAGS.MotionInvalid}u) == 0u;
  let motion_non_identity = !eengine_instance_motion_identity(instance);
  let mat_slot = instance.material_handle & 0xffffu;
  var geo_sig = rev_hash(2166136261u, instance.instance_lifetime_generation);
  geo_sig = rev_hash(geo_sig, eengine_instance_geometry_generation(instance));
  geo_sig = rev_hash(geo_sig, instance.geometry_record_index);
  var entry_sig = 0u;
  var entry_rev = 0u;
  if (mat_slot < native_material_count()) {
    let entry = native_material_entry(mat_slot);
    entry_sig = entry.signature;
    entry_rev = entry.value_revision;
  }
  var mat_sig = rev_hash(2166136261u, instance.material_handle);
  mat_sig = rev_hash(mat_sig, instance.flags);
  mat_sig = rev_hash(mat_sig, mat_slot);
  mat_sig = rev_hash(mat_sig, entry_sig);
  mat_sig = rev_hash(mat_sig, entry_rev);
  let rev_flags =
    select(0u, 1u, motion_valid && entry_rev != 0u) |
    select(0u, 2u, motion_non_identity) |
    select(0u, 4u, (instance.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u);
  rev_table[settings.w + slot] = vec4u(geo_sig, mat_sig, mat_slot + 1u, rev_flags);
}
`;
