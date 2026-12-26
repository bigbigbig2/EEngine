import { VSM_FILTER_DATA_BYTES } from "./GpuVsmFilterAbi.js";
import {
  LOCAL_VSM_FACE_PROJ_BYTES,
  LOCAL_VSM_FACE_STRIDE,
  LOCAL_VSM_LIGHT_HEADER_BYTES
} from "./GpuLocalVsmAbi.js";
/** Internal V5 ABI used by the production Final Pixel frame program. */
export const FINAL_PIXEL_DIRECTORY_WORDS = 8;
export const FINAL_PIXEL_LIGHTING_RANGES_BYTES = 80;
export const FINAL_PIXEL_CONTACT_SHADOW_UNUSED = 0xffffffff;
export const NATIVE_LOCAL_CONTACT_SHADOW_BINDING = 26;
export const NATIVE_AMBIENT_FILL_BINDING = 27;
export const FINAL_PIXEL_DIRECTORY_WGSL = /* wgsl */ `
struct NativeMaterialDirectoryEntry {
  constant_base: u32,
  program_index: u32,
  binding_set: u32,
  execution_bin: u32,
  signature: u32,
  value_revision: u32,
  reserved: vec2u,
}
`;

export const NATIVE_TEMPORAL_SEED_FORMAT = "rg32uint" as const;
export const NATIVE_TEMPORAL_SEED_BYTES = 8;
export const NATIVE_TEMPORAL_RESPONSE_BYTES = 4;
/** Response.z: 0 opaque, 1 threshold MASK, 0.5 hashed MASK. Mask.w stores
 * reason bits 0..4 plus this independent coverage class in normalized u8. */
export const NATIVE_TEMPORAL_HASHED_COVERAGE_BIT = 32;
export const NATIVE_TEMPORAL_IDENTITY_FORMAT = "r32uint" as const;
export const NATIVE_TEMPORAL_IDENTITY_BYTES = 4;
export const NATIVE_TEMPORAL_INSTANCE_REV_STRIDE = 16;
export const NATIVE_TEMPORAL_GROUND_COVER_SENTINEL = 0xfffffffd;
export const NATIVE_TEMPORAL_IMPOSTOR_SENTINEL = 0xfffffffe;
export const NATIVE_TEMPORAL_SKY_SENTINEL = 0xffffffff;
/** Static-scene per-pixel footprint (response 4 B + ping-pong r32uint identity 2x4 B = 12 B/px).
 * Lazy dynamic_velocity (+8 B/px) is allocated only when wind/groundCover/impostors are active. */
export const NATIVE_TEMPORAL_ALLOCATION_BYTES =
  NATIVE_TEMPORAL_RESPONSE_BYTES + 2 * NATIVE_TEMPORAL_IDENTITY_BYTES;
export const NATIVE_TEMPORAL_SEED_VIEW_BYTES = 384;
export const TEMPORAL_SEED_MOTION_SCALE = 524287;

const seedScratchBuffer = new ArrayBuffer(4);
const seedScratchFloat = new Float32Array(seedScratchBuffer);
const seedScratchUint = new Uint32Array(seedScratchBuffer);

/** Deterministic CPU bit-exact reference matching pack_temporal_seed in WGSL. */
export function packTemporalSeedCpu(
  motionX: number,
  motionY: number,
  expectedDepth: number
): readonly [number, number] {
  const quantizeMotion = (value: number): number => {
    const clamped = Math.max(-2.0, Math.min(2.0, Math.fround(value)));
    const scaled = Math.round(Math.fround(clamped * TEMPORAL_SEED_MOTION_SCALE));
    return (scaled | 0) & 0x1fffff;
  };
  const qx = quantizeMotion(motionX);
  const qy = quantizeMotion(motionY);
  seedScratchFloat[0] = Math.max(0.0, Math.min(3.402823e38, Math.fround(expectedDepth)));
  const depthBits = seedScratchUint[0]!;
  const roundedDepth = depthBits > 0 ? Math.min(depthBits + 0x100, 0x7f7fffff) : 0;
  const qd = (roundedDepth >>> 9) & 0x3fffff;
  const word0 = (qx | ((qy & 0x7ff) << 21)) >>> 0;
  const word1 = ((qy >>> 11) | (qd << 10)) >>> 0;
  return [word0, word1];
}

/** Deterministic CPU bit-exact reference matching unpack_temporal_seed in WGSL. */
export function unpackTemporalSeedCpu(
  word0: number,
  word1: number
): { readonly motion: readonly [number, number]; readonly expectedDepth: number } {
  const w0 = word0 >>> 0;
  const w1 = word1 >>> 0;
  const qx = w0 & 0x1fffff;
  const qy = ((w0 >>> 21) | ((w1 & 0x3ff) << 11)) >>> 0;
  const sx = (qx << 11) >> 11;
  const sy = (qy << 11) >> 11;
  const invScale = Math.fround(1.0 / TEMPORAL_SEED_MOTION_SCALE);
  const mx = Math.fround(Math.fround(sx) * invScale);
  const my = Math.fround(Math.fround(sy) * invScale);
  seedScratchUint[0] = ((w1 >>> 10) << 9) >>> 0;
  return {
    motion: [mx, my],
    expectedDepth: seedScratchFloat[0]!
  };
}

export const TEMPORAL_SEED_CODEC_WGSL = /* wgsl */ `
struct TemporalSeedFacts {
  motion: vec2f,
  expected_depth: f32,
}

const TEMPORAL_SEED_MOTION_SCALE: f32 = 524287.0;
const TEMPORAL_SEED_INV_MOTION_SCALE: f32 = 1.0 / 524287.0;

fn pack_temporal_seed(motion: vec2f, expected_depth: f32) -> vec2u {
  let qx = u32(i32(round(clamp(motion.x, -2.0, 2.0) * TEMPORAL_SEED_MOTION_SCALE))) & 0x1fffffu;
  let qy = u32(i32(round(clamp(motion.y, -2.0, 2.0) * TEMPORAL_SEED_MOTION_SCALE))) & 0x1fffffu;
  let depth_bits = bitcast<u32>(clamp(expected_depth, 0.0, 3.402823e38));
  let rounded_depth = select(0u, min(depth_bits + 0x100u, 0x7f7fffffu), depth_bits > 0u);
  let qd = (rounded_depth >> 9u) & 0x3fffffu;
  let word0 = qx | ((qy & 0x7ffu) << 21u);
  let word1 = (qy >> 11u) | (qd << 10u);
  return vec2u(word0, word1);
}

fn unpack_temporal_seed(raw: vec2u) -> TemporalSeedFacts {
  let qx = raw.x & 0x1fffffu;
  let qy = (raw.x >> 21u) | ((raw.y & 0x3ffu) << 11u);
  let mx = f32(i32(qx << 11u) >> 11) * TEMPORAL_SEED_INV_MOTION_SCALE;
  let my = f32(i32(qy << 11u) >> 11) * TEMPORAL_SEED_INV_MOTION_SCALE;
  let expected_depth = bitcast<f32>((raw.y >> 10u) << 9u);
  return TemporalSeedFacts(vec2f(mx, my), expected_depth);
}
`;
export interface NativeTemporalSeedViewOptions {
  readonly hasDynamicVelocity?: boolean;
  readonly currRevBase?: number;
  readonly prevRevBase?: number;
  readonly revCapacity?: number;
}

function mulMat4Float64(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[row]! * b0 + a[4 + row]! * b1 + a[8 + row]! * b2 + a[12 + row]! * b3;
    }
  }
  return out;
}

export function packNativeTemporalSeedView(
  width: number,
  height: number,
  previousValid: boolean,
  matrices: readonly [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>, ArrayLike<number>],
  options?: NativeTemporalSeedViewOptions
): Uint8Array<ArrayBuffer> {
  for (const value of [width, height]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 0xffffffff) {
      throw new RangeError("Seed view extent must be a nonzero u32");
    }
  }
  const bytes = new Uint8Array(NATIVE_TEMPORAL_SEED_VIEW_BYTES);
  const floats = new Float32Array(bytes.buffer);
  const uints = new Uint32Array(bytes.buffer);
  matrices.forEach((matrix, index) => {
    if (matrix.length !== 16) {
      throw new RangeError("Seed cameras require complete matrices");
    }
    for (let lane = 0; lane < 16; lane++) {
      const value = Math.fround(matrix[lane]!);
      if (!Number.isFinite(value)) {
        throw new RangeError("Seed camera must be finite f32");
      }
      floats[index * 16 + lane] = value;
    }
  });
  uints.set([width, height, Number(previousValid), Number(options?.hasDynamicVelocity ?? false)], 64);

  // Float64 analytic static-reprojection matrix: prev_proj * prev_view * curr_inv_view * curr_inv_proj.
  const [currInvProj, currInvView, prevView, prevProj] = matrices;
  const prevViewFromCurrNdc = mulMat4Float64(prevView, mulMat4Float64(currInvView, currInvProj));
  const prevClipFromCurrNdc = mulMat4Float64(prevProj, prevViewFromCurrNdc);
  for (let lane = 0; lane < 16; lane++) {
    const val = Math.fround(prevClipFromCurrNdc[lane]!);
    floats[68 + lane] = Number.isFinite(val) ? val : 0;
  }
  // -row2(prev_view * curr_inv_view * curr_inv_proj)
  for (let col = 0; col < 4; col++) {
    const val = Math.fround(-prevViewFromCurrNdc[col * 4 + 2]!);
    floats[84 + col] = Number.isFinite(val) ? val : 0;
  }
  // row3(curr_inv_proj)
  for (let col = 0; col < 4; col++) {
    const val = Math.fround(currInvProj[col * 4 + 3]!);
    floats[88 + col] = Number.isFinite(val) ? val : 0;
  }
  uints.set(
    [
      (options?.currRevBase ?? 0) >>> 0,
      (options?.prevRevBase ?? 0) >>> 0,
      (options?.revCapacity ?? 0) >>> 0,
      0
    ],
    92
  );
  return bytes;
}

export const NATIVE_TEMPORAL_SEED_VIEW_WGSL = /* wgsl */ `
struct NativeTemporalSeedView {
  current_inverse_projection: mat4x4f,
  current_inverse_view: mat4x4f,
  previous_view: mat4x4f,
  previous_projection: mat4x4f,
  control: vec4u, // width, height, previous_valid, has_dynamic_velocity
  prev_clip_from_curr_ndc: mat4x4f,
  prev_neg_z_from_curr_ndc: vec4f,
  curr_inv_proj_row3: vec4f,
  rev_control: vec4u, // curr_rev_base, prev_rev_base, rev_capacity, reserved
}
`;

/**
 * Shared WGSL helpers for lossless r32uint + per-instance revision factorization and
 * 4-FMA analytic static reprojection + on-the-fly rigid motion + lazy dynamic_velocity override.
 * Caller must include `GPU_INSTANCE_RECORD_WGSL`, `NATIVE_TEMPORAL_SEED_VIEW_WGSL`, and
 * `TEMPORAL_SEED_CODEC_WGSL` and declare the named bindings.
 */
export function temporalMotionHelperWgsl(bindings: {
  readonly view: string;
  readonly dynamicVelocity: string;
  readonly instanceRevs: string;
  readonly sourceInstances: string;
}): string {
  const { view, dynamicVelocity, instanceRevs, sourceInstances } = bindings;
  return /* wgsl */ `
struct TemporalReprojResult {
  motion: vec2f,
  expected_depth: f32,
  valid: bool,
  curr_rev: vec4u,
  has_rev: bool,
}

fn temporal_identity_expand(id: u32, rev_base: u32, rev_cap: u32) -> vec4u {
  if (id >= 1u && id < ${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u) {
    let slot = id - 1u;
    if (slot < rev_cap && rev_base + slot < arrayLength(&${instanceRevs})) {
      let rev = ${instanceRevs}[rev_base + slot];
      return vec4u(id, rev.x, rev.y, rev.z);
    }
    return vec4u(id, 0u, 0u, 0u);
  }
  if (id == ${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u) {
    return vec4u(${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u, 1u, 0u, 1u);
  }
  if (id == ${NATIVE_TEMPORAL_IMPOSTOR_SENTINEL}u) {
    return vec4u(${NATIVE_TEMPORAL_IMPOSTOR_SENTINEL}u, 0u, 0u, 1u);
  }
  return vec4u(id, 0u, 0u, 0u);
}

fn temporal_reproject_static_motion(pixel: vec2u, depth: f32) -> vec2f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(${view}.control.xy);
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let ndc4 = vec4f(ndc, depth, 1.0);
  let w_cv = dot(${view}.curr_inv_proj_row3, ndc4);
  let inv_w = select(0.0, 1.0 / w_cv, abs(w_cv) > 1e-12);
  let clip = (${view}.prev_clip_from_curr_ndc * ndc4) * inv_w;
  let expected_depth = max(dot(${view}.prev_neg_z_from_curr_ndc, ndc4) * inv_w, 0.0);
  if (
    all(abs(clip) < vec4f(3.402823466e38)) &&
    clip.w > 1e-6 &&
    clip.z >= 0.0 &&
    clip.z <= clip.w &&
    expected_depth > 0.0
  ) {
    let prev_uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
    let motion = uv - prev_uv;
    if (all(prev_uv >= vec2f(0.0)) && all(prev_uv < vec2f(1.0)) && all(abs(motion) < vec2f(2.0))) {
      return motion;
    }
  }
  return vec2f(0.0);
}

fn temporal_reproject_pixel(pixel: vec2u, depth: f32, id: u32) -> TemporalReprojResult {
  var result: TemporalReprojResult;
  if (${view}.control.z == 0u || id == 0u) {
    return result;
  }
  if (id == ${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u || id == ${NATIVE_TEMPORAL_IMPOSTOR_SENTINEL}u) {
    if (${view}.control.w != 0u) {
      let dyn_raw = textureLoad(${dynamicVelocity}, vec2i(pixel), 0).xy;
      let dyn_facts = unpack_temporal_seed(dyn_raw);
      result.motion = dyn_facts.motion;
      result.expected_depth = dyn_facts.expected_depth;
      result.valid = dyn_facts.expected_depth > 0.0;
    }
    return result;
  }
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(${view}.control.xy);
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  if (id == ${NATIVE_TEMPORAL_SKY_SENTINEL}u || !(depth > 0.0 && depth <= 1.0)) {
    let point = ${view}.current_inverse_projection * vec4f(ndc, 1.0, 1.0);
    let direction = normalize(point.xyz / max(abs(point.w), 1e-6));
    let world = ${view}.current_inverse_view * vec4f(direction, 0.0);
    let clip = ${view}.previous_projection * (${view}.previous_view * world);
    if (all(abs(clip) < vec4f(3.402823466e38)) && clip.w > 1e-6) {
      let prev_uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
      let motion = uv - prev_uv;
      if (all(prev_uv >= vec2f(0.0)) && all(prev_uv < vec2f(1.0)) && all(abs(motion) < vec2f(2.0))) {
        result.motion = motion;
        result.expected_depth = 0.0;
        result.valid = true;
      }
    }
    return result;
  }
  let slot = id - 1u;
  var rev_flags = 1u;
  if (slot < ${view}.rev_control.z && ${view}.rev_control.x + slot < arrayLength(&${instanceRevs})) {
    let rev = ${instanceRevs}[${view}.rev_control.x + slot];
    result.curr_rev = rev;
    result.has_rev = true;
    rev_flags = rev.w;
  }
  if ((rev_flags & 1u) == 0u) {
    return result;
  }
  if ((rev_flags & 4u) != 0u && ${view}.control.w != 0u) {
    let dyn_raw = textureLoad(${dynamicVelocity}, vec2i(pixel), 0).xy;
    if (dyn_raw.y != 0u) {
      let dyn_facts = unpack_temporal_seed(dyn_raw);
      result.motion = dyn_facts.motion;
      result.expected_depth = dyn_facts.expected_depth;
      result.valid = dyn_facts.expected_depth > 0.0;
      return result;
    }
  }
  let ndc4 = vec4f(ndc, depth, 1.0);
  var clip = vec4f(0.0);
  var expected_depth = 0.0;
  if ((rev_flags & 2u) != 0u && slot < arrayLength(&${sourceInstances})) {
    let v_curr_h = ${view}.current_inverse_projection * ndc4;
    let v_curr = v_curr_h.xyz / select(1.0, v_curr_h.w, abs(v_curr_h.w) > 1e-12);
    let world_pos = (${view}.current_inverse_view * vec4f(v_curr, 1.0)).xyz;
    let inst = ${sourceInstances}[slot];
    let prev_world = vec3f(
      dot(inst.previous_from_current_affine_0.xyz, world_pos) + inst.previous_from_current_affine_0.w,
      dot(inst.previous_from_current_affine_1.xyz, world_pos) + inst.previous_from_current_affine_1.w,
      dot(inst.previous_from_current_affine_2.xyz, world_pos) + inst.previous_from_current_affine_2.w
    );
    let prev_view = ${view}.previous_view * vec4f(prev_world, 1.0);
    clip = ${view}.previous_projection * prev_view;
    expected_depth = max(-prev_view.z, 0.0);
  } else {
    let w_cv = dot(${view}.curr_inv_proj_row3, ndc4);
    let inv_w = select(0.0, 1.0 / w_cv, abs(w_cv) > 1e-12);
    clip = (${view}.prev_clip_from_curr_ndc * ndc4) * inv_w;
    expected_depth = max(dot(${view}.prev_neg_z_from_curr_ndc, ndc4) * inv_w, 0.0);
  }
  if (
    all(abs(clip) < vec4f(3.402823466e38)) &&
    clip.w > 1e-6 &&
    clip.z >= 0.0 &&
    clip.z <= clip.w &&
    expected_depth > 0.0
  ) {
    let prev_uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
    let motion = uv - prev_uv;
    if (all(prev_uv >= vec2f(0.0)) && all(prev_uv < vec2f(1.0)) && all(abs(motion) < vec2f(2.0))) {
      result.motion = motion;
      result.expected_depth = expected_depth;
      result.valid = true;
    }
  }
  return result;
}
`;
}

export interface LocalVsmDirectorySegment {
  readonly lightCount: number;
  readonly faceCount: number;
  readonly atlasDimension: number;
  readonly slotStride: number;
  readonly border: number;
  readonly temporalPhase: number;
  readonly flags?: number;
}

export interface FinalPixelLightingDirectoryPlan {
  readonly lookupCount: number;
  readonly descriptorCount: number;
  readonly descriptorOffset: number;
  readonly lookupOffset: number;
  readonly lookupBytes: number;
  readonly descriptorBytes: number;
  readonly filterNoiseOffset: number;
  readonly filterNoiseBytes: number;
  readonly localShadowLightCount: number;
  readonly localShadowFaceCount: number;
  readonly localShadowHeaderOffset: number;
  readonly localShadowHeaderBytes: number;
  readonly localShadowFaceOffset: number;
  readonly localShadowFaceBytes: number;
  readonly localShadowDescriptorOffset: number;
  readonly localShadowDescriptorBytes: number;
  /** Private same-frame camera pixel angular size and current unqualified request count, immediately after descriptors. */
  readonly localShadowFootprintOffset: number;
  readonly localShadowFootprintBytes: number;
  readonly bytes: number;
  readonly words: Uint32Array<ArrayBuffer>;
}

/** Disjoint VSM/local producer views and immutable filter data, one binding.
 * Descriptor offset respects storage binding alignment; padding is <=255B on
 * the supported 256-byte-alignment profile. Reject incompatible capabilities
 * before allocation, rather than truncate a producer's domain. */
export function planFinalPixelLightingDirectory(
  limits: Pick<
    GPUSupportedLimits,
    "minStorageBufferOffsetAlignment" | "maxBufferSize" | "maxStorageBufferBindingSize"
  >,
  lookupCount: number,
  descriptorCount: number,
  filterNoiseBytes = 0,
  localShadow?: LocalVsmDirectorySegment,
  localContactTuples?: readonly [number, number, number, number]
): FinalPixelLightingDirectoryPlan {
  for (const count of [lookupCount, descriptorCount]) {
    if (!Number.isSafeInteger(count) || count < 1 || count > 0xffffffff) {
      throw new RangeError("Final Pixel directory requires complete nonempty u32 domains");
    }
  }
  const alignment = limits.minStorageBufferOffsetAlignment;
  if (alignment < 4 || alignment > 256 || alignment % 4 !== 0) {
    throw new RangeError("Final Pixel directory alignment exceeds its frozen padding budget");
  }
  const lookupBytes = lookupCount * 8;
  const descriptorBytes = descriptorCount * 16;
  // Keep the existing producer offsets independent of Native window admission.
  const descriptorOffset = 0;
  const lookupOffset = Math.ceil(descriptorBytes / alignment) * alignment;
  if (filterNoiseBytes !== 0 && filterNoiseBytes !== VSM_FILTER_DATA_BYTES) {
    throw new RangeError("Final Pixel requires a complete VSM noise sequence and rotation table");
  }
  const filterNoiseOffset = lookupOffset + lookupBytes;
  const baseBytes = filterNoiseOffset + filterNoiseBytes;
  const localShadowLightCount = localShadow && localShadow.faceCount > 0 ? localShadow.lightCount : 0;
  const localShadowFaceCount = localShadow && localShadow.faceCount > 0 ? localShadow.faceCount : 0;
  const localShadowHeaderOffset = localShadowFaceCount > 0 ? Math.ceil(baseBytes / 16) * 16 : baseBytes;
  const localShadowHeaderBytes = localShadowLightCount * LOCAL_VSM_LIGHT_HEADER_BYTES;
  const localShadowFaceOffset = localShadowHeaderOffset + localShadowHeaderBytes;
  const localShadowFaceBytes = localShadowFaceCount * LOCAL_VSM_FACE_PROJ_BYTES;
  const localShadowDescriptorOffset = localShadowFaceOffset + localShadowFaceBytes;
  const localShadowDescriptorCount = localShadowFaceCount * LOCAL_VSM_FACE_STRIDE;
  const localShadowDescriptorBytes = localShadowDescriptorCount * 4;
  const localShadowFootprintOffset = localShadowDescriptorOffset + localShadowDescriptorBytes;
  const localShadowFootprintBytes = localShadowFaceCount > 0 ? 8 : 0;
  const bytes = localShadowFootprintOffset + localShadowFootprintBytes;
  if (
    !Number.isSafeInteger(bytes) ||
    bytes / 4 > 0xffffffff ||
    bytes > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)
  ) {
    throw new RangeError("Final Pixel lighting directory exceeds negotiated capacity");
  }
  const packedAtlas =
    localShadow && localShadowFaceCount > 0
      ? ((localShadow.atlasDimension & 0xffff) | ((localShadow.slotStride & 0xffff) << 16)) >>> 0
      : 0;
  const packedFilter =
    localShadow && localShadowFaceCount > 0
      ? ((localShadow.border & 0xff) |
          ((localShadow.temporalPhase & 0xff) << 8) |
          (((localShadow.flags ?? 0) & 0xffff) << 16)) >>>
        0
      : 0;
  return Object.freeze({
    lookupCount,
    descriptorCount,
    descriptorOffset,
    lookupOffset,
    lookupBytes,
    descriptorBytes,
    filterNoiseOffset,
    filterNoiseBytes,
    localShadowLightCount,
    localShadowFaceCount,
    localShadowHeaderOffset,
    localShadowHeaderBytes,
    localShadowFaceOffset,
    localShadowFaceBytes,
    localShadowDescriptorOffset,
    localShadowDescriptorBytes,
    localShadowFootprintOffset,
    localShadowFootprintBytes,
    bytes,
    words: new Uint32Array([
      lookupOffset / 4,
      lookupCount,
      descriptorOffset / 4,
      descriptorCount,
      0,
      filterNoiseOffset / 4,
      0,
      0,
      localShadowHeaderOffset / 4,
      localShadowLightCount,
      localShadowFaceOffset / 4,
      localShadowFaceCount,
      localShadowDescriptorOffset / 4,
      localShadowDescriptorCount,
      packedAtlas,
      packedFilter,
      (localContactTuples?.[0] ?? FINAL_PIXEL_CONTACT_SHADOW_UNUSED) >>> 0,
      (localContactTuples?.[1] ?? FINAL_PIXEL_CONTACT_SHADOW_UNUSED) >>> 0,
      (localContactTuples?.[2] ?? FINAL_PIXEL_CONTACT_SHADOW_UNUSED) >>> 0,
      (localContactTuples?.[3] ?? FINAL_PIXEL_CONTACT_SHADOW_UNUSED) >>> 0
    ])
  });
}

export const FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL = /* wgsl */ `
@group(1) @binding(2) var<storage, read> lighting_directory: array<u32>;
struct FinalPixelLightingRanges {
  local_vsm: vec4u,
  segments: vec4u, // reserved, noise word offset, reserved, reserved
  local_shadow_meta: vec4u, // headerWordOffset, headerCount, faceWordOffset, faceCount
  local_shadow_desc: vec4u, // descWordOffset, descCount, atlasDim|(slotStride<<16), border|(phase<<8)
  local_contact_tuples: vec4u, // Hero local light tuples (isSpot<<24|slot) mapped to local contact shadow layers 0..3; 0xffffffff = unused
}
@group(1) @binding(9) var<uniform> lighting_ranges: FinalPixelLightingRanges;
`;
export const FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL = /* wgsl */ `
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn final_pixel_local_lookup(index: u32) -> LocalLightLookup {
  let at = lighting_ranges.local_vsm.x + index * 2u;
  if (index >= lighting_ranges.local_vsm.y || at + 1u >= arrayLength(&lighting_directory)) {
    return LocalLightLookup(0u, 0u);
  }
  return LocalLightLookup(lighting_directory[at], lighting_directory[at + 1u]);
}
var<private> final_pixel_receiver: vec2u;
fn final_pixel_receiver_lookup(index: u32) -> LocalLightLookup {
  return final_pixel_local_lookup(index);
}
fn final_pixel_vsm_descriptor_count() -> u32 {
  return lighting_ranges.local_vsm.w;
}
fn final_pixel_vsm_descriptor(index: u32) -> VsmSamplingDescriptor {
  let at = lighting_ranges.local_vsm.z + index * 4u;
  if (index >= lighting_ranges.local_vsm.w || at + 3u >= arrayLength(&lighting_directory)) {
    return VsmSamplingDescriptor(0u, 0u, VSM_QUERY_MISSING, 0u);
  }
  return VsmSamplingDescriptor(lighting_directory[at], lighting_directory[at + 1u],
    lighting_directory[at + 2u], lighting_directory[at + 3u]);
}
`;
