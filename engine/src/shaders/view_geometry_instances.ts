import { FINAL_PIXEL_DIRECTORY_WGSL } from "../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { nativePublicationAccessors } from "../gpu/NativePublicationAbi.js";

/**
 * View-independent 64 B HotFrameInstance snapshot over GPU-compacted visible/patch physical slots.
 * Shared across Main View, Sun VSM, Local VSM, and Precipitation. Cold fields stay in `source`
 * (`EEngineInstanceRecord`) so hot raster/cull loops read exactly 1 GPU cache line per instance.
 *
 * Wave 2 (W2.3): For the main opaque view (`settings.z > 0`), also stamps the current half of the
 * ping-pong `rev_table` (`vec4u` per instance: geometry_sig, material_sig, mat_slot + 1, motion/wind flags)
 * in zero extra passes, enabling lossless 128-bit temporal identity parity from 32-bit `instance_id_tex`.
 */
export const VIEW_GEOMETRY_INSTANCES_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}

struct VisibleSlotList {
  count: u32,
  items: array<u32>,
}

@group(0) @binding(0) var<uniform> settings: vec4u; // x=slotCap, y=generation, z=revCap (0 disables), w=currRevBase
@group(0) @binding(1) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> slots: VisibleSlotList;
@group(0) @binding(3) var<storage, read_write> records: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<storage, read> materials: array<u32>;
@group(0) @binding(5) var<storage, read_write> rev_table: array<vec4u>;
${nativePublicationAccessors("materials")}

fn rev_hash(value: u32, word: u32) -> u32 {
  return (value ^ word) * 16777619u;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u) {
  let at = id.x + id.y * grid.x * 64u;
  let count = min(slots.count, settings.x);
  if (at >= count || at >= arrayLength(&slots.items)) {
    return;
  }
  let slot = slots.items[at];
  if (slot >= arrayLength(&source) || slot >= arrayLength(&records)) {
    return;
  }
  let instance = source[slot];
  let c0 = instance.current_affine_0.xyz;
  let c1 = instance.current_affine_1.xyz;
  let c2 = instance.current_affine_2.xyz;
  let det = dot(c0, cross(c1, c2));
  let len0_sq = dot(c0, c0);
  let len1_sq = dot(c1, c1);
  let len2_sq = dot(c2, c2);
  let xy = abs(dot(c0, c1));
  let xz = abs(dot(c0, c2));
  let yz = abs(dot(c1, c2));
  let max_sq = max(len0_sq, max(len1_sq, len2_sq));
  let min_sq = min(len0_sq, min(len1_sq, len2_sq));
  let gershgorin_sq = max(len0_sq + xy + xz, max(len1_sq + xy + yz, len2_sq + xz + yz));
  let conservative_scale = sqrt(max(gershgorin_sq, 0.0)) * 1.0000009536743164;
  let ortho_err = max(xy, max(yz, xz));
  let non_uniform = (max_sq - min_sq) > max_sq * 1e-4 || ortho_err > max_sq * 1e-4;
  var flags = instance.flags & ~(
    GPU_FRAME_INSTANCE_FLAG_MOTION_INVALID |
    GPU_FRAME_INSTANCE_FLAG_MIRRORED |
    GPU_FRAME_INSTANCE_FLAG_NON_UNIFORM |
    GPU_FRAME_INSTANCE_FLAG_MOTION |
    ${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u
  );
  let motion_valid = (instance.motion_flags & ${GPU_INSTANCE_FLAGS.MotionInvalid}u) == 0u;
  if (!motion_valid) {
    flags |= GPU_FRAME_INSTANCE_FLAG_MOTION_INVALID;
  }
  if (det < 0.0) {
    flags |= GPU_FRAME_INSTANCE_FLAG_MIRRORED;
  }
  if (non_uniform) {
    flags |= GPU_FRAME_INSTANCE_FLAG_NON_UNIFORM;
  }
  let motion_non_identity = !eengine_instance_motion_identity(instance);
  if (motion_non_identity) {
    flags |= GPU_FRAME_INSTANCE_FLAG_MOTION;
  }
  if (motion_non_identity || instance.dynamic_revision != 0u) {
    flags |= ${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u;
  }
  let mat_slot = instance.material_handle & 0xffffu;
  records[slot] = EEngineFrameInstanceRecord(
    instance.current_affine_0,
    instance.current_affine_1,
    instance.current_affine_2,
    mat_slot,
    flags,
    settings.y,
    conservative_scale
  );
  if (settings.z > 0u && slot < settings.z && settings.w + slot < arrayLength(&rev_table)) {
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
}
`;
