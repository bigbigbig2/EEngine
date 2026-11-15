import { VSM_FILTER_DATA_BYTES } from "./GpuVsmFilterAbi.js";
/** Internal V5 ABI used by the production Final Pixel frame program. */
export const FINAL_PIXEL_DIRECTORY_WORDS = 8;
export const FINAL_PIXEL_LIGHTING_RANGES_BYTES = 32;
export const FINAL_PIXEL_DIRECTORY_WGSL = /* wgsl */ `
struct NativeMaterialDirectoryEntry {
  constant_base: u32,
  program_index: u32,
  binding_set: u32,
  execution_bin: u32,
  signature: u32,
  value_revision: u32,
  recipe: vec2u, // geometry/gradient needs (u16 each), material/publication feature flags
}
`;

export const NATIVE_TEMPORAL_SEED_BYTES = 16;
export const NATIVE_TEMPORAL_RESPONSE_BYTES = 4;
/** Response.z: 0 opaque, 1 threshold MASK, 0.5 hashed MASK. Mask.w stores
 * reason bits 0..4 plus this independent coverage class in normalized u8. */
export const NATIVE_TEMPORAL_HASHED_COVERAGE_BIT = 32;
export const NATIVE_TEMPORAL_IDENTITY_BYTES = 16;
export const NATIVE_TEMPORAL_ALLOCATION_BYTES =
  NATIVE_TEMPORAL_SEED_BYTES + NATIVE_TEMPORAL_RESPONSE_BYTES + 2 * NATIVE_TEMPORAL_IDENTITY_BYTES;
export const NATIVE_TEMPORAL_SEED_VIEW_BYTES = 272;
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

export interface FinalPixelLightingDirectoryPlan {
  readonly lookupCount: number;
  readonly descriptorCount: number;
  readonly descriptorOffset: number;
  readonly lookupOffset: number;
  readonly lookupBytes: number;
  readonly descriptorBytes: number;
  readonly filterNoiseOffset: number;
  readonly filterNoiseBytes: number;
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
  filterNoiseBytes = 0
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
  const bytes = baseBytes;
  if (
    !Number.isSafeInteger(bytes) ||
    bytes / 4 > 0xffffffff ||
    bytes > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)
  ) {
    throw new RangeError("Final Pixel lighting directory exceeds negotiated capacity");
  }
  return Object.freeze({
    lookupCount,
    descriptorCount,
    descriptorOffset,
    lookupOffset,
    lookupBytes,
    descriptorBytes,
    filterNoiseOffset,
    filterNoiseBytes,
    bytes,
    words: new Uint32Array([
      lookupOffset / 4,
      lookupCount,
      descriptorOffset / 4,
      descriptorCount,
      0,
      filterNoiseOffset / 4,
      0,
      0
    ])
  });
}

export const FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL = /* wgsl */ `
@group(1) @binding(2) var<storage, read> lighting_directory: array<u32>;
struct FinalPixelLightingRanges {
  local_vsm: vec4u,
  segments: vec4u, // reserved, noise word offset, reserved, reserved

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
