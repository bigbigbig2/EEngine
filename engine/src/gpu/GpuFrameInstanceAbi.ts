import { GPU_INSTANCE_FLAGS } from "./GpuInstanceAbi.js";

/**
 * View-independent 64 B HotFrameInstance (exactly 1 GPU cache line; 22k instances = 1.41 MiB L2-resident).
 * Shared by Main View, Sun VSM, Local VSM, and Precipitation. Cold fields (wind_params,
 * previous_from_current_affine, geometry_record_index, instance_lifetime_generation) remain in
 * immutable `scene.instances` (EEngineInstanceRecord) and are only bound by passes that need them.
 */
export const GPU_FRAME_INSTANCE_STRIDE = 64;
export const GPU_FRAME_INSTANCE_WORDS = 16;
export const GPU_FRAME_INSTANCE_OFFSETS = Object.freeze({
  affine0: 0,
  affine1: 16,
  affine2: 32,
  materialAndBin: 48,
  flags: 52,
  generation: 56,
  conservativeScale: 60
});

export const GPU_FRAME_INSTANCE_WGSL = /* wgsl */ `
const GPU_FRAME_INSTANCE_FLAG_ACTIVE: u32 = ${GPU_INSTANCE_FLAGS.Active}u;
const GPU_FRAME_INSTANCE_FLAG_GEOMETRY_PENDING: u32 = ${GPU_INSTANCE_FLAGS.GeometryPending}u;
const GPU_FRAME_INSTANCE_FLAG_MOTION_INVALID: u32 = ${GPU_INSTANCE_FLAGS.MotionInvalid}u;
const GPU_FRAME_INSTANCE_FLAG_MIRRORED: u32 = ${GPU_INSTANCE_FLAGS.MirrorHandedness}u;
const GPU_FRAME_INSTANCE_FLAG_NON_UNIFORM: u32 = ${GPU_INSTANCE_FLAGS.NonUniformScale}u;
const GPU_FRAME_INSTANCE_FLAG_MOTION: u32 = ${GPU_INSTANCE_FLAGS.MotionNonIdentity}u;

struct EEngineFrameInstanceRecord {
  affine_0: vec4f,         // 0..15:  col0.xyz, trans.x
  affine_1: vec4f,         // 16..31: col1.xyz, trans.y
  affine_2: vec4f,         // 32..47: col2.xyz, trans.z
  material_and_bin: u32,   // 48..51: material_handle[0..15] | (raster_bin[16..31] << 16)
  flags: u32,              // 52..55: GPU_INSTANCE_FLAGS | MotionInvalid | MirrorHandedness | NonUniformScale | MotionNonIdentity
  generation: u32,         // 56..59: frame generation
  conservative_scale: f32, // 60..63: max axis scale length
}

fn hot_instance_active(inst: EEngineFrameInstanceRecord) -> bool {
  return (inst.flags & (GPU_FRAME_INSTANCE_FLAG_ACTIVE | GPU_FRAME_INSTANCE_FLAG_GEOMETRY_PENDING)) ==
    GPU_FRAME_INSTANCE_FLAG_ACTIVE;
}

fn hot_instance_motion_valid(inst: EEngineFrameInstanceRecord) -> bool {
  return (inst.flags & GPU_FRAME_INSTANCE_FLAG_MOTION_INVALID) == 0u;
}

fn hot_instance_motion_identity(inst: EEngineFrameInstanceRecord) -> bool {
  return (inst.flags & GPU_FRAME_INSTANCE_FLAG_MOTION) == 0u;
}

fn hot_instance_material(inst: EEngineFrameInstanceRecord) -> u32 {
  return inst.material_and_bin & 0xffffu;
}

fn hot_instance_bin(inst: EEngineFrameInstanceRecord) -> u32 {
  return inst.material_and_bin >> 16u;
}

fn hot_instance_mirrored(flags: u32) -> bool {
  return (flags & GPU_FRAME_INSTANCE_FLAG_MIRRORED) != 0u;
}

fn hot_instance_det_sign(flags: u32) -> f32 {
  return select(1.0, -1.0, (flags & GPU_FRAME_INSTANCE_FLAG_MIRRORED) != 0u);
}

fn hot_instance_object_to_world(inst: EEngineFrameInstanceRecord) -> mat4x4f {
  return mat4x4f(
    vec4f(inst.affine_0.xyz, 0.0),
    vec4f(inst.affine_1.xyz, 0.0),
    vec4f(inst.affine_2.xyz, 0.0),
    vec4f(inst.affine_0.w, inst.affine_1.w, inst.affine_2.w, 1.0)
  );
}

fn hot_instance_world_position(inst: EEngineFrameInstanceRecord, local: vec3f) -> vec3f {
  return inst.affine_0.xyz * local.x +
    inst.affine_1.xyz * local.y +
    inst.affine_2.xyz * local.z +
    vec3f(inst.affine_0.w, inst.affine_1.w, inst.affine_2.w);
}

fn hot_instance_normal_matrix(inst: EEngineFrameInstanceRecord) -> mat3x3f {
  let c0 = inst.affine_0.xyz;
  let c1 = inst.affine_1.xyz;
  let c2 = inst.affine_2.xyz;
  if ((inst.flags & GPU_FRAME_INSTANCE_FLAG_NON_UNIFORM) == 0u) {
    return mat3x3f(c0, c1, c2);
  }
  let n0 = cross(c1, c2);
  let n1 = cross(c2, c0);
  let n2 = cross(c0, c1);
  let s = hot_instance_det_sign(inst.flags);
  return mat3x3f(n0 * s, n1 * s, n2 * s);
}

fn hot_instance_transform_normal(inst: EEngineFrameInstanceRecord, local: vec3f, geometric: vec3f) -> vec3f {
  let raw = hot_instance_normal_matrix(inst) * local;
  let len2 = dot(raw, raw);
  return select(geometric, raw * inverseSqrt(len2), len2 > 1e-16);
}

fn hot_instance_cone_eye_obj(inst: EEngineFrameInstanceRecord, camera_world: vec3f) -> vec3f {
  let c0 = inst.affine_0.xyz;
  let c1 = inst.affine_1.xyz;
  let c2 = inst.affine_2.xyz;
  let d_eye = camera_world - vec3f(inst.affine_0.w, inst.affine_1.w, inst.affine_2.w);
  let n0 = cross(c1, c2);
  let n1 = cross(c2, c0);
  let n2 = cross(c0, c1);
  let det = dot(c0, n0);
  if (abs(det) < 1e-12) {
    return vec3f(0.0);
  }
  return vec3f(dot(n0, d_eye), dot(n1, d_eye), dot(n2, d_eye)) / det;
}
`;
