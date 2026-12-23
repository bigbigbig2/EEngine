import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_OFFSETS
} from "./GpuInstanceAbi.js";

/**
 * View-independent 64 B HotFrameInstance (exactly 1 GPU cache line; 22k instances = 1.41 MiB L2-resident).
 * Owned by GpuScene and updated strictly once per world-change InstanceDelta across Main View,
 * Transparent View, Sun VSM, Local VSM, and Precipitation. Cold fields (wind_params,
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

/**
 * View-independent 64 B WorldInstanceBounds (1 GPU cache line per physical slot).
 * Published once per world-change InstanceDelta alongside HotFrameInstance so every view's
 * instance pre-cull reads 64 B instead of 160 B with zero repeated world-AABB or world-sphere
 * matrix transforms across Main, Transparent, Sun VSM, Local VSM, and Precipitation views.
 */
export const GPU_WORLD_INSTANCE_BOUNDS_STRIDE = 64;
export const GPU_WORLD_INSTANCE_BOUNDS_WORDS = 16;
export const GPU_WORLD_INSTANCE_BOUNDS_OFFSETS = Object.freeze({
  aabbCenterFlags: 0,
  aabbExtentRadius: 16,
  sphereCenterOriginX: 32,
  originYZPad: 48
});

const WORLD_HOT_INSTANCE_GENERATIONS = new WeakMap<GPUBuffer, number>();

/** Registers a GpuScene-owned world-persistent HotFrameInstance buffer and its active epoch. */
export function registerWorldHotInstancesBuffer(buffer: GPUBuffer, generation: number): void {
  WORLD_HOT_INSTANCE_GENERATIONS.set(buffer, generation >>> 0);
}

/**
 * Returns the active world HotFrameInstance epoch for a GpuScene-owned buffer,
 * or 0 for synthetic/standalone buffers (signaling shaders to fall back to frame generation).
 */
export function worldHotInstanceGeneration(buffer: GPUBuffer | undefined | null): number {
  return buffer ? (WORLD_HOT_INSTANCE_GENERATIONS.get(buffer) ?? 0) : 0;
}

const WORLD_BOUNDS_GUARD = 0.0000019073486328125; // 2^-19, matches cull_instance_bounds_visible
const WORLD_SPHERE_GUARD = 0.00000095367431640625; // 2^-20, matches hierarchy_transform_sphere
const WORLD_SCALE_GUARD = 1.0000009536743164; // 1 + 2^-20, matches hierarchy_conservative_scale
const WORLD_CENTER_LIMIT = 1e19;

/**
 * Derives both the 64 B `EEngineFrameInstanceRecord` and 64 B `EEngineWorldInstanceBounds`
 * from one 160 B `EEngineInstanceRecord` in a single allocation-free pass.
 * Matches `VIEW_GEOMETRY_INSTANCES_WGSL`, `cull_instance_bounds_visible`, and
 * `hierarchy_transform_sphere` math bit-for-bit within f32 rounding.
 */
export function packWorldDerivedInstanceSlot(
  srcView: DataView,
  srcOffset: number,
  hotDstView: DataView,
  hotDstOffset: number,
  boundsDstView: DataView,
  boundsDstOffset: number,
  hotGeneration: number
): void {
  const affine = srcOffset + GPU_INSTANCE_RECORD_OFFSETS.current_affine;
  const c0x = srcView.getFloat32(affine, true);
  const c0y = srcView.getFloat32(affine + 4, true);
  const c0z = srcView.getFloat32(affine + 8, true);
  const tx = srcView.getFloat32(affine + 12, true);
  const c1x = srcView.getFloat32(affine + 16, true);
  const c1y = srcView.getFloat32(affine + 20, true);
  const c1z = srcView.getFloat32(affine + 24, true);
  const ty = srcView.getFloat32(affine + 28, true);
  const c2x = srcView.getFloat32(affine + 32, true);
  const c2y = srcView.getFloat32(affine + 36, true);
  const c2z = srcView.getFloat32(affine + 40, true);
  const tz = srcView.getFloat32(affine + 44, true);

  const det =
    c0x * (c1y * c2z - c1z * c2y) +
    c0y * (c1z * c2x - c1x * c2z) +
    c0z * (c1x * c2y - c1y * c2x);
  const len0Sq = c0x * c0x + c0y * c0y + c0z * c0z;
  const len1Sq = c1x * c1x + c1y * c1y + c1z * c1z;
  const len2Sq = c2x * c2x + c2y * c2y + c2z * c2z;
  const xy = Math.abs(c0x * c1x + c0y * c1y + c0z * c1z);
  const xz = Math.abs(c0x * c2x + c0y * c2y + c0z * c2z);
  const yz = Math.abs(c1x * c2x + c1y * c2y + c1z * c2z);
  const maxSq = Math.max(len0Sq, len1Sq, len2Sq);
  const minSq = Math.min(len0Sq, len1Sq, len2Sq);
  const gershgorinSq = Math.max(len0Sq + xy + xz, len1Sq + xy + yz, len2Sq + xz + yz);
  const conservativeScale = Math.fround(Math.sqrt(Math.max(gershgorinSq, 0)) * WORLD_SCALE_GUARD);
  const orthoErr = Math.max(xy, yz, xz);
  const nonUniform = maxSq - minSq > maxSq * 1e-4 || orthoErr > maxSq * 1e-4;

  const rawFlags = srcView.getUint32(srcOffset + GPU_INSTANCE_RECORD_OFFSETS.flags, true);
  const motionFlags = srcView.getUint32(srcOffset + GPU_INSTANCE_RECORD_OFFSETS.motion_flags, true);
  const dynamicRevision = srcView.getUint32(srcOffset + GPU_INSTANCE_RECORD_OFFSETS.dynamic_revision, true);
  const materialHandle = srcView.getUint32(srcOffset + GPU_INSTANCE_RECORD_OFFSETS.material_handle, true);

  const prev = srcOffset + GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine;
  const motionIdentity =
    srcView.getFloat32(prev, true) === 1 &&
    srcView.getFloat32(prev + 4, true) === 0 &&
    srcView.getFloat32(prev + 8, true) === 0 &&
    srcView.getFloat32(prev + 12, true) === 0 &&
    srcView.getFloat32(prev + 16, true) === 0 &&
    srcView.getFloat32(prev + 20, true) === 1 &&
    srcView.getFloat32(prev + 24, true) === 0 &&
    srcView.getFloat32(prev + 28, true) === 0 &&
    srcView.getFloat32(prev + 32, true) === 0 &&
    srcView.getFloat32(prev + 36, true) === 0 &&
    srcView.getFloat32(prev + 40, true) === 1 &&
    srcView.getFloat32(prev + 44, true) === 0;
  const motionValid = (motionFlags & GPU_INSTANCE_FLAGS.MotionInvalid) === 0;
  const motionNonIdentity = !motionIdentity;

  const clearedMask =
    ~(
      GPU_INSTANCE_FLAGS.MotionInvalid |
      GPU_INSTANCE_FLAGS.MirrorHandedness |
      GPU_INSTANCE_FLAGS.NonUniformScale |
      GPU_INSTANCE_FLAGS.MotionNonIdentity |
      GPU_INSTANCE_FLAGS.DynamicShadowCaster
    ) >>> 0;
  let hotFlags = (rawFlags & clearedMask) >>> 0;
  if (!motionValid) hotFlags = (hotFlags | GPU_INSTANCE_FLAGS.MotionInvalid) >>> 0;
  if (det < 0) hotFlags = (hotFlags | GPU_INSTANCE_FLAGS.MirrorHandedness) >>> 0;
  if (nonUniform) hotFlags = (hotFlags | GPU_INSTANCE_FLAGS.NonUniformScale) >>> 0;
  if (motionNonIdentity) hotFlags = (hotFlags | GPU_INSTANCE_FLAGS.MotionNonIdentity) >>> 0;
  if (motionNonIdentity || dynamicRevision !== 0) {
    hotFlags = (hotFlags | GPU_INSTANCE_FLAGS.DynamicShadowCaster) >>> 0;
  }

  // Write 64 B EEngineFrameInstanceRecord
  hotDstView.setFloat32(hotDstOffset, c0x, true);
  hotDstView.setFloat32(hotDstOffset + 4, c0y, true);
  hotDstView.setFloat32(hotDstOffset + 8, c0z, true);
  hotDstView.setFloat32(hotDstOffset + 12, tx, true);
  hotDstView.setFloat32(hotDstOffset + 16, c1x, true);
  hotDstView.setFloat32(hotDstOffset + 20, c1y, true);
  hotDstView.setFloat32(hotDstOffset + 24, c1z, true);
  hotDstView.setFloat32(hotDstOffset + 28, ty, true);
  hotDstView.setFloat32(hotDstOffset + 32, c2x, true);
  hotDstView.setFloat32(hotDstOffset + 36, c2y, true);
  hotDstView.setFloat32(hotDstOffset + 40, c2z, true);
  hotDstView.setFloat32(hotDstOffset + 44, tz, true);
  hotDstView.setUint32(hotDstOffset + 48, materialHandle & 0xffff, true);
  hotDstView.setUint32(hotDstOffset + 52, hotFlags, true);
  hotDstView.setUint32(hotDstOffset + 56, rawFlags !== 0 ? (hotGeneration >>> 0) : 0, true);
  hotDstView.setFloat32(hotDstOffset + 60, conservativeScale, true);

  // Derive 64 B EEngineWorldInstanceBounds (world AABB + tight world sphere + origin + raw flags)
  const bMinOff = srcOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_min;
  const bMaxOff = srcOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_max;
  const lowX = srcView.getFloat32(bMinOff, true);
  const lowY = srcView.getFloat32(bMinOff + 4, true);
  const lowZ = srcView.getFloat32(bMinOff + 8, true);
  const highX = srcView.getFloat32(bMaxOff, true);
  const highY = srcView.getFloat32(bMaxOff + 4, true);
  const highZ = srcView.getFloat32(bMaxOff + 8, true);

  let wcX = 0;
  let wcY = 0;
  let wcZ = 0;
  let weX = -1; // negative x encodes unbounded fail-open
  let weY = 0;
  let weZ = 0;
  if (
    Number.isFinite(lowX) && Number.isFinite(lowY) && Number.isFinite(lowZ) &&
    Number.isFinite(highX) && Number.isFinite(highY) && Number.isFinite(highZ) &&
    highX >= lowX && highY >= lowY && highZ >= lowZ
  ) {
    const cx = (lowX + highX) * 0.5;
    const cy = (lowY + highY) * 0.5;
    const cz = (lowZ + highZ) * 0.5;
    const ex = (highX - lowX) * 0.5;
    const ey = (highY - lowY) * 0.5;
    const ez = (highZ - lowZ) * 0.5;
    const ac0x = Math.abs(c0x), ac0y = Math.abs(c0y), ac0z = Math.abs(c0z);
    const ac1x = Math.abs(c1x), ac1y = Math.abs(c1y), ac1z = Math.abs(c1z);
    const ac2x = Math.abs(c2x), ac2y = Math.abs(c2y), ac2z = Math.abs(c2z);
    const acx = Math.abs(cx), acy = Math.abs(cy), acz = Math.abs(cz);
    const wcx = c0x * cx + c1x * cy + c2x * cz + tx;
    const wcy = c0y * cx + c1y * cy + c2y * cz + ty;
    const wcz = c0z * cx + c1z * cy + c2z * cz + tz;
    const absX = ac0x * acx + ac1x * acy + ac2x * acz + Math.abs(tx);
    const absY = ac0y * acx + ac1y * acy + ac2y * acz + Math.abs(ty);
    const absZ = ac0z * acx + ac1z * acy + ac2z * acz + Math.abs(tz);
    const radX = ac0x * ex + ac1x * ey + ac2x * ez + absX * WORLD_BOUNDS_GUARD;
    const radY = ac0y * ex + ac1y * ey + ac2y * ez + absY * WORLD_BOUNDS_GUARD;
    const radZ = ac0z * ex + ac1z * ey + ac2z * ez + absZ * WORLD_BOUNDS_GUARD;
    if (
      Number.isFinite(wcx) && Number.isFinite(wcy) && Number.isFinite(wcz) &&
      Number.isFinite(radX) && Number.isFinite(radY) && Number.isFinite(radZ) &&
      Math.abs(wcx) < WORLD_CENTER_LIMIT &&
      Math.abs(wcy) < WORLD_CENTER_LIMIT &&
      Math.abs(wcz) < WORLD_CENTER_LIMIT
    ) {
      wcX = wcx;
      wcY = wcy;
      wcZ = wcz;
      weX = Math.max(0, radX);
      weY = Math.max(0, radY);
      weZ = Math.max(0, radZ);
    }
  }

  const sOff = srcOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_sphere;
  const lsX = srcView.getFloat32(sOff, true);
  const lsY = srcView.getFloat32(sOff + 4, true);
  const lsZ = srcView.getFloat32(sOff + 8, true);
  const lsR = srcView.getFloat32(sOff + 12, true);
  const wsX = c0x * lsX + c1x * lsY + c2x * lsZ + tx;
  const wsY = c0y * lsX + c1y * lsY + c2y * lsZ + ty;
  const wsZ = c0z * lsX + c1z * lsY + c2z * lsZ + tz;
  const magX = (Math.abs(c0x * lsX) + Math.abs(c1x * lsY) + Math.abs(c2x * lsZ) + Math.abs(tx)) * WORLD_SPHERE_GUARD;
  const magY = (Math.abs(c0y * lsX) + Math.abs(c1y * lsY) + Math.abs(c2y * lsZ) + Math.abs(ty)) * WORLD_SPHERE_GUARD;
  const magZ = (Math.abs(c0z * lsX) + Math.abs(c1z * lsY) + Math.abs(c2z * lsZ) + Math.abs(tz)) * WORLD_SPHERE_GUARD;
  const centerError = Math.hypot(magX, magY, magZ);
  const wsR = lsR * conservativeScale + centerError;
  const wsValid =
    wsR > 0 &&
    Number.isFinite(wsX) && Number.isFinite(wsY) && Number.isFinite(wsZ) &&
    Number.isFinite(wsR) &&
    Math.abs(wsX) < WORLD_CENTER_LIMIT &&
    Math.abs(wsY) < WORLD_CENTER_LIMIT &&
    Math.abs(wsZ) < WORLD_CENTER_LIMIT;

  boundsDstView.setFloat32(boundsDstOffset, wcX, true);
  boundsDstView.setFloat32(boundsDstOffset + 4, wcY, true);
  boundsDstView.setFloat32(boundsDstOffset + 8, wcZ, true);
  // Propagate derived DynamicShadowCaster bit so world-bounds shadow pre-cull routes moving rigid/skinned
  // casters to the dynamic VSM layer instead of static-only Pyramid 1.
  boundsDstView.setUint32(
    boundsDstOffset + 12,
    (rawFlags | (hotFlags & GPU_INSTANCE_FLAGS.DynamicShadowCaster)) >>> 0,
    true
  );
  boundsDstView.setFloat32(boundsDstOffset + 16, weX, true);
  boundsDstView.setFloat32(boundsDstOffset + 20, weY, true);
  boundsDstView.setFloat32(boundsDstOffset + 24, weZ, true);
  boundsDstView.setFloat32(boundsDstOffset + 28, wsValid ? wsR : -1, true);
  boundsDstView.setFloat32(boundsDstOffset + 32, wsValid ? wsX : 0, true);
  boundsDstView.setFloat32(boundsDstOffset + 36, wsValid ? wsY : 0, true);
  boundsDstView.setFloat32(boundsDstOffset + 40, wsValid ? wsZ : 0, true);
  boundsDstView.setFloat32(boundsDstOffset + 44, tx, true);
  boundsDstView.setFloat32(boundsDstOffset + 48, ty, true);
  boundsDstView.setFloat32(boundsDstOffset + 52, tz, true);
  boundsDstView.setFloat32(boundsDstOffset + 56, conservativeScale, true);
  boundsDstView.setUint32(boundsDstOffset + 60, rawFlags !== 0 ? (hotGeneration >>> 0) : 0, true);
}

export const GPU_WORLD_INSTANCE_BOUNDS_WGSL = /* wgsl */ `
struct EEngineWorldInstanceBounds {
  // xyz: world AABB center, w: raw instance flags (bitcast<u32>)
  aabb_center_flags: vec4f,
  // xyz: world AABB half-extent (x < 0.0 => unbounded fail-open), w: tight world sphere radius (< 0.0 => invalid)
  aabb_extent_radius: vec4f,
  // xyz: tight world sphere center, w: object origin X (transform[3].x)
  sphere_center_origin_x: vec4f,
  // xy: object origin YZ (transform[3].yz), z: conservative_scale, w: generation (bitcast<u32>)
  origin_yz_pad: vec4f,
}

fn world_bounds_flags(wb: EEngineWorldInstanceBounds) -> u32 {
  return bitcast<u32>(wb.aabb_center_flags.w);
}

fn world_bounds_active(wb: EEngineWorldInstanceBounds) -> bool {
  return (world_bounds_flags(wb) & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.GeometryPending}u) == ${GPU_INSTANCE_FLAGS.Active}u;
}

fn world_bounds_unbounded(wb: EEngineWorldInstanceBounds) -> bool {
  return wb.aabb_extent_radius.x < 0.0;
}

fn world_bounds_origin(wb: EEngineWorldInstanceBounds) -> vec3f {
  return vec3f(wb.sphere_center_origin_x.w, wb.origin_yz_pad.x, wb.origin_yz_pad.y);
}
`;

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
