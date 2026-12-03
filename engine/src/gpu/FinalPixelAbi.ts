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
export const NATIVE_TEMPORAL_IDENTITY_BYTES = 16;
export const NATIVE_TEMPORAL_ALLOCATION_BYTES =
  NATIVE_TEMPORAL_SEED_BYTES + NATIVE_TEMPORAL_RESPONSE_BYTES + 2 * NATIVE_TEMPORAL_IDENTITY_BYTES;
export const NATIVE_TEMPORAL_SEED_VIEW_BYTES = 272;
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
export function packNativeTemporalSeedView(
  width: number,
  height: number,
  previousValid: boolean,
  matrices: readonly [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>, ArrayLike<number>]
): Uint8Array<ArrayBuffer> {
  for (const value of [width, height]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 0xffffffff) {
      throw new RangeError("Seed view extent must be a nonzero u32");
    }
  }
  const bytes = new Uint8Array(NATIVE_TEMPORAL_SEED_VIEW_BYTES);
  const floats = new Float32Array(bytes.buffer);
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
  new Uint32Array(bytes.buffer).set([width, height, Number(previousValid), 0], 64);
  return bytes;
}
export const NATIVE_TEMPORAL_SEED_VIEW_WGSL = /* wgsl */ `
struct NativeTemporalSeedView {
  current_inverse_projection: mat4x4f,
  current_inverse_view: mat4x4f,
  previous_view: mat4x4f,
  previous_projection: mat4x4f,
  control: vec4u, // width, height, previous-valid, reserved
}
`;

export interface LocalVsmDirectorySegment {
  readonly lightCount: number;
  readonly faceCount: number;
  readonly atlasDimension: number;
  readonly slotStride: number;
  readonly border: number;
  readonly temporalPhase: number;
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
  const bytes = localShadowDescriptorOffset + localShadowDescriptorBytes;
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
      ? ((localShadow.border & 0xff) | ((localShadow.temporalPhase & 0xff) << 8)) >>> 0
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
  local_contact_tuples: vec4u, // Hero local light tuples (isSpot<<24|slot) mapped to BendSSS layers 0..3; 0xffffffff = unused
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
