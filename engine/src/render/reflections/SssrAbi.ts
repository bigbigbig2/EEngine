import { encodeFloat16 } from "../../core/Float16.js";
import { screenSpaceReflectionRate, type ScreenSpaceReflectionResolution } from "./ScreenSpaceReflectionsSettings.js";

export type SssrProfile = "off" | "base" | "base-coat";
export type SssrLobeCount = 1 | 2;
export type SssrDiagnosticMode =
  "hit-confidence" | "history-acceptance" | "sampling" | "reprojection-reason" | "endpoint-length";
export type SssrSignalCaptureMode = "raw" | "reprojected";

export function isSssrProfile(profile: SssrProfile | undefined): boolean {
  return profile === "base" || profile === "base-coat";
}

export function sssrReceiverStride(lobes: SssrLobeCount): number {
  if (lobes !== 1 && lobes !== 2) {
    throw new RangeError("SSSR receiver requires one or two lobes");
  }
  return 8 + 4 * lobes;
}
export const SSSR_UNIFORM_BYTES = 544;
/** Scalar/vec2 storage layout, 24 bytes: pixel, reverse-Z, packed base/coat.
 * Exact identity is borrowed from current/previous full Native identity at the mapped pixel. */
export const SSSR_WORK_SURFACE_BYTES = 24;
export const SSSR_RAY_BYTES = 8;
export const SSSR_COUNT_BYTES = 16;
export const SSSR_TRACE_ARGS_BYTES = 12;
export const SSSR_MAX_DEPTH_MIPS = 7;
export const SSSR_PREPARE_ARGS_OFFSET = SSSR_TRACE_ARGS_BYTES * 2 + 4;
export const SSSR_SPARSE_DENOISE_ARGS_OFFSET =
  SSSR_PREPARE_ARGS_OFFSET + SSSR_MAX_DEPTH_MIPS * SSSR_TRACE_ARGS_BYTES;
export const SSSR_INDIRECT_ARGS_BYTES = SSSR_SPARSE_DENOISE_ARGS_OFFSET + SSSR_TRACE_ARGS_BYTES + 4;
export const SSSR_INDIRECT_LAYOUT_WGSL = /* wgsl */ `
struct SssrIndirectGrid {
  x: u32,
  y: u32,
  z: u32,
}
struct SssrIndirectWork {
  trace: SssrIndirectGrid,
  denoise: SssrIndirectGrid,
  total_rays: u32,
  prepare: array<SssrIndirectGrid, ${SSSR_MAX_DEPTH_MIPS}>,
  sparse_denoise: SssrIndirectGrid,
  active_tile_count: u32,
}
`;
export const SSSR_NOISE_BYTES = 819200;
export const SSSR_SOURCE_REVISION = "c6efa6bf7f2027b3ec94f28578bb5965eabb9e55";

export const SSSR_ROUGHNESS_ROUTING_WGSL = /* wgsl */ `
fn sssr_roughness_weight(alpha: f32, maximum_alpha: f32) -> f32 {
  return 1.0 - smoothstep(maximum_alpha * (81.0 / 121.0), maximum_alpha, alpha);
}
`;

export interface SssrMemorySettings {
  readonly maxBytes?: number;
  readonly ownerMaxBytes?: number;
}

export function resolveSssrMemorySettings(input: SssrMemorySettings = {}): Required<SssrMemorySettings> {
  const maxBytes = input.maxBytes ?? 384 * 1024 * 1024;
  const ownerMaxBytes = input.ownerMaxBytes ?? 768 * 1024 * 1024;
  if (
    ![maxBytes, ownerMaxBytes].every((value) => Number.isSafeInteger(value) && value > 0) ||
    ownerMaxBytes < maxBytes
  ) {
    throw new RangeError("SSSR memory ceilings must be positive safe integers, owner >= active");
  }
  return Object.freeze({ maxBytes, ownerMaxBytes });
}

export interface SssrCapacity {
  readonly lobeCount: SssrLobeCount;
  readonly width: number;
  readonly height: number;
  readonly pixels: number;
  readonly workWidth: number;
  readonly workHeight: number;
  readonly workPixels: number;
  readonly rate: 1 | 2 | 4;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tiles: number;
  readonly mipCount: number;
  readonly depthBytes: number;
  readonly receiverBytes: number;
  readonly rayBytes: number;
  /** Includes borrowed receiver allocation and one shared noise allocation. */
  readonly activeBytes: number;
  readonly ownedBytes: number;
}

export function planSssrCapacity(
  width: number,
  height: number,
  limits: Pick<
    GPUSupportedLimits,
    | "maxTextureDimension2D"
    | "maxTextureArrayLayers"
    | "maxBufferSize"
    | "maxStorageBufferBindingSize"
    | "maxUniformBufferBindingSize"
    | "maxComputeWorkgroupsPerDimension"
    | "maxStorageTexturesPerShaderStage"
    | "maxStorageBuffersPerShaderStage"
    | "maxSampledTexturesPerShaderStage"
    | "maxComputeWorkgroupStorageSize"
    | "maxComputeInvocationsPerWorkgroup"
    | "maxComputeWorkgroupSizeX"
    | "maxComputeWorkgroupSizeY"
  >,
  memory: SssrMemorySettings = {},
  debug = false,
  lobeCount: SssrLobeCount = 2,
  signalCapture = false,
  reflectionResolution: ScreenSpaceReflectionResolution = "low-rate"
): SssrCapacity {
  if (
    ![width, height].every(
      (value) => Number.isSafeInteger(value) && value > 0 && value <= limits.maxTextureDimension2D
    )
  ) {
    throw new RangeError("SSSR viewport exceeds texture capacity");
  }
  if (lobeCount !== 1 && lobeCount !== 2) {
    throw new RangeError("SSSR requires one or two independent lobes");
  }
  const pixels = width * height;
  const rate = screenSpaceReflectionRate(reflectionResolution);
  const workWidth = Math.ceil(width / rate);
  const workHeight = Math.ceil(height / rate);
  const workPixels = workWidth * workHeight;
  const tilesX = Math.ceil(workWidth / 8);
  const tilesY = Math.ceil(workHeight / 8);
  const tiles = tilesX * tilesY;
  const rayBytes = workPixels * SSSR_RAY_BYTES;
  const receiverBytes = pixels * sssrReceiverStride(lobeCount);
  if (
    !Number.isSafeInteger(pixels) ||
    pixels > 0xffffffff ||
    Math.max(receiverBytes, workPixels * SSSR_WORK_SURFACE_BYTES, rayBytes) >
      Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)
  ) {
    throw new RangeError("SSSR full receiver/ray identity exceeds storage binding capacity");
  }
  const groupLimit = limits.maxComputeWorkgroupsPerDimension;
  if (Math.ceil(width / 8) > groupLimit || Math.ceil(height / 8) > groupLimit ||
      Math.ceil(workPixels / 64) > groupLimit * groupLimit || groupLimit < 16) {
    throw new RangeError("SSSR dispatch exceeds two-dimensional capacity");
  }
  if (
    limits.maxStorageTexturesPerShaderStage < 4 ||
    limits.maxStorageBuffersPerShaderStage < 8 ||
    limits.maxSampledTexturesPerShaderStage < 10 ||
    limits.maxComputeWorkgroupStorageSize < 1600 ||
    limits.maxComputeInvocationsPerWorkgroup < 64 ||
    limits.maxComputeWorkgroupSizeX < 64 ||
    limits.maxComputeWorkgroupSizeY < 8 ||
    limits.maxUniformBufferBindingSize < SSSR_UNIFORM_BYTES ||
    limits.maxTextureDimension2D < 128
  ) {
    throw new RangeError(
      "SSSR complete profile requires four storage textures, eight buffers, ten sampled textures and 1600 B shared memory"
    );
  }
  const mipCount = Math.min(SSSR_MAX_DEPTH_MIPS, Math.floor(Math.log2(Math.max(width, height))) + 1);
  let depthBytes = mipCount === 1 ? 4 : 0;
  for (let mip = 1; mip < mipCount; mip++) {
    depthBytes += 4 * Math.max(1, width >> mip) * Math.max(1, height >> mip);
  }
  const unionBitBytes = Math.max(1, Math.ceil(tiles / 32)) * 4;
  // Per lobe: two RGBA16F radiance + two RGBA16F statistics histories (32B/work).
  // Shared: two 24B work surfaces, raw+temporal RGBA16F (16), ray length (4), rays (8),
  // active_tiles list (4B/tile) and 1-bit/tile union_tile_bits mask.
  // Output stays full rate. No tile averages, full-rate geometry history or radiance copies.
  // The nearest depth pyramid (depthBytes) is the shared NearestDepth product, not owned here.
  const ownedBytes =
    (32 * lobeCount + 76) * workPixels +
    8 * pixels +
    4 * tiles +
    unionBitBytes +
    SSSR_NOISE_BYTES +
    SSSR_UNIFORM_BYTES * lobeCount +
    SSSR_COUNT_BYTES + SSSR_INDIRECT_ARGS_BYTES;
  const activeBytes =
    ownedBytes + receiverBytes + (debug ? 4 * pixels : 0) + (signalCapture ? 8 * workPixels : 0);
  if (activeBytes > resolveSssrMemorySettings(memory).maxBytes) {
    throw new RangeError("SSSR active working set exceeds its memory ceiling");
  }
  return Object.freeze({
    lobeCount,
    width,
    height,
    pixels,
    workWidth,
    workHeight,
    workPixels,
    rate,
    tilesX,
    tilesY,
    tiles,
    mipCount,
    depthBytes,
    receiverBytes,
    rayBytes,
    activeBytes,
    ownedBytes
  });
}

function packSssrGuideCpu(nx: number, ny: number, nz: number, alpha: number): number {
  const lenSq = nx * nx + ny * ny + nz * nz;
  let x = 0;
  let y = 0;
  let z = 1;
  if (lenSq > 1e-20) {
    const invLen = 1 / Math.sqrt(lenSq);
    x = nx * invLen;
    y = ny * invLen;
    z = nz * invLen;
  }
  const denom = Math.max(Math.abs(x) + Math.abs(y) + Math.abs(z), 1e-20);
  let ox = x / denom;
  let oy = y / denom;
  if (z < 0) {
    const sx = ox >= 0 ? 1 : -1;
    const sy = oy >= 0 ? 1 : -1;
    const fx = (1 - Math.abs(oy)) * sx;
    const fy = (1 - Math.abs(ox)) * sy;
    ox = fx;
    oy = fy;
  }
  const qx = Math.min(2046, Math.max(0, Math.floor((ox * 0.5 + 0.5) * 2046 + 0.5)));
  const qy = Math.min(2046, Math.max(0, Math.floor((oy * 0.5 + 0.5) * 2046 + 0.5)));
  const clampedAlpha = alpha > 0 ? Math.min(alpha, 1) : 0;
  const qa = Math.min(1023, Math.max(0, Math.floor(Math.sqrt(clampedAlpha) * 1023 + 0.5)));
  return (qx | (qy << 11) | (qa << 22)) >>> 0;
}

function pack4x8UnormCpu(r: number, g: number, b: number, a: number): number {
  const qr = Math.min(255, Math.max(0, Math.floor(Math.min(Math.max(r, 0), 1) * 255 + 0.5)));
  const qg = Math.min(255, Math.max(0, Math.floor(Math.min(Math.max(g, 0), 1) * 255 + 0.5)));
  const qb = Math.min(255, Math.max(0, Math.floor(Math.min(Math.max(b, 0), 1) * 255 + 0.5)));
  const qa = Math.min(255, Math.max(0, Math.floor(Math.min(Math.max(a, 0), 1) * 255 + 0.5)));
  return (qr | (qg << 8) | (qb << 16) | (qa << 24)) >>> 0;
}

function packSssrRgb8E5FlagsCpu(rIn: number, gIn: number, bIn: number, flags: number): number {
  const flagBits = ((flags & 7) << 29) >>> 0;
  const r = Math.min(Math.max(rIn, 0), 65280);
  const g = Math.min(Math.max(gIn, 0), 65280);
  const b = Math.min(Math.max(bIn, 0), 65280);
  const maxC = Math.max(r, g, b);
  if (!(maxC >= 5.9604644775e-8)) {
    return flagBits;
  }
  let expShared = Math.min(31, Math.max(0, Math.floor(Math.log2(maxC)) + 16));
  let denom = 2 ** (expShared - 23);
  if (Math.floor(maxC / denom + 0.5) >= 256 && expShared < 31) {
    expShared += 1;
    denom *= 2;
  }
  const invDenom = 1 / denom;
  const qr = Math.min(255, Math.max(0, Math.floor(r * invDenom + 0.5)));
  const qg = Math.min(255, Math.max(0, Math.floor(g * invDenom + 0.5)));
  const qb = Math.min(255, Math.max(0, Math.floor(b * invDenom + 0.5)));
  return (qr | (qg << 8) | (qb << 16) | (expShared << 24) | flagBits) >>> 0;
}

/** Three/four planar u32 regions (12/16 B/px); canonical input has sixteen fields.
 * Plane 0: base oct normal (2x11-bit) + sqrt(alpha) (10-bit).
 * Plane 1 (2 lobes only): coat oct normal (2x11-bit) + sqrt(alpha) (10-bit).
 * Plane lobes: RGBA8 unorm response.
 * Plane lobes+1: RGB8E5 HDR baseline (bits 0..28) + exact 3-bit flags (bits 29..31). */
export function packSssrReceiver(
  values: readonly number[],
  target: Uint32Array,
  pixel = 0,
  lobes: SssrLobeCount = 2
): void {
  const wordsPerPixel = sssrReceiverStride(lobes) / 4;
  const pixels = target.length / wordsPerPixel;
  if (
    values.length !== 16 ||
    !Number.isInteger(pixels) ||
    !Number.isSafeInteger(pixel) ||
    pixel < 0 ||
    pixel >= pixels
  ) {
    throw new RangeError("SSSR receiver requires sixteen values, a planar target and a valid pixel");
  }
  if (!Number.isInteger(values[15]) || values[15]! < 0 || values[15]! > 7) {
    throw new RangeError("SSSR receiver flags must be the exact three-bit mask");
  }
  if (lobes === 1 && (values[11] !== 0 || (values[15]! & 4) !== 0)) {
    throw new RangeError("Base-only receiver cannot publish a coat response");
  }
  for (let pair = 0; pair < 8; pair++) {
    const low = encodeFloat16(values[pair * 2]!);
    const high = encodeFloat16(values[pair * 2 + 1]!);
    if ((low & 0x7c00) === 0x7c00 || (high & 0x7c00) === 0x7c00) {
      throw new RangeError("SSSR receiver contains non-finite half values");
    }
  }
  target[pixel] = packSssrGuideCpu(values[0]!, values[1]!, values[2]!, values[3]!);
  if (lobes === 2) {
    target[pixels + pixel] = packSssrGuideCpu(values[4]!, values[5]!, values[6]!, values[7]!);
  }
  target[lobes * pixels + pixel] = pack4x8UnormCpu(values[8]!, values[9]!, values[10]!, values[11]!);
  target[(lobes + 1) * pixels + pixel] = packSssrRgb8E5FlagsCpu(
    values[12]!,
    values[13]!,
    values[14]!,
    values[15]!
  );
}

export const SSSR_WORK_SURFACE_WGSL = /* wgsl */ `
struct SssrWorkSurface {
  pixel: u32,
  z: f32,
  base: vec2u,
  coat: vec2u,
}
`;

const SSSR_GUIDE_CODEC_WGSL = /* wgsl */ `
fn sssr_oct_sign_not_zero(v: vec2f) -> vec2f {
  return vec2f(select(-1.0, 1.0, v.x >= 0.0), select(-1.0, 1.0, v.y >= 0.0));
}
fn sssr_unpack_guide(word: u32) -> vec4f {
  let ox = clamp(f32(word & 2047u) * (1.0 / 1023.0) - 1.0, -1.0, 1.0);
  let oy = clamp(f32((word >> 11u) & 2047u) * (1.0 / 1023.0) - 1.0, -1.0, 1.0);
  var n = vec3f(ox, oy, 1.0 - abs(ox) - abs(oy));
  if (n.z < 0.0) {
    let folded = (vec2f(1.0) - abs(n.yx)) * sssr_oct_sign_not_zero(n.xy);
    n.x = folded.x;
    n.y = folded.y;
  }
  let normal = n * inverseSqrt(max(dot(n, n), 1e-20));
  let r = f32(word >> 22u) * (1.0 / 1023.0);
  return vec4f(normal, r * r);
}
fn sssr_unpack_rgb8e5(word: u32) -> vec3f {
  let scale = exp2(f32(i32((word >> 24u) & 31u) - 23));
  return vec3f(
    f32(word & 255u),
    f32((word >> 8u) & 255u),
    f32((word >> 16u) & 255u)
  ) * scale;
}
`;

export const SSSR_RECEIVER_WGSL = /* wgsl */ `
struct SssrReceiver {
  base: vec4f,
  coat: vec4f,
  response: vec4f,
  baseline: vec4f,
}
${SSSR_GUIDE_CODEC_WGSL}
fn sssr_receiver(index: u32) -> SssrReceiver {
  let pixels = frame.dimensions.x * frame.dimensions.y;
  let lobes = u32(frame.physical.z);
  let baseline_word = receivers[(lobes + 1u) * pixels + index];
  let flags = baseline_word >> 29u;
  if ((flags & 1u) == 0u) {
    return SssrReceiver(vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
  }
  let base = sssr_unpack_guide(receivers[index]);
  var coat = vec4f(base.xyz, 1.0);
  if (lobes == 2u && (flags & 4u) != 0u) {
    coat = sssr_unpack_guide(receivers[pixels + index]);
  }
  var response = vec4f(0.0);
  var baseline_rgb = vec3f(0.0);
  if ((flags & 6u) != 0u) {
    response = unpack4x8unorm(receivers[lobes * pixels + index]);
    baseline_rgb = sssr_unpack_rgb8e5(baseline_word);
  }
  return SssrReceiver(base, coat, response, vec4f(baseline_rgb, f32(flags)));
}
fn sssr_receiver_guide(index: u32, lobe: u32) -> vec4f {
  let pixels = frame.dimensions.x * frame.dimensions.y;
  return sssr_unpack_guide(receivers[lobe * pixels + index]);
}
fn sssr_receiver_alpha(index: u32, lobe: u32) -> f32 {
  let pixels = frame.dimensions.x * frame.dimensions.y;
  let r = f32(receivers[lobe * pixels + index] >> 22u) * (1.0 / 1023.0);
  return r * r;
}
fn sssr_receiver_flags(index: u32) -> u32 {
  let pixels = frame.dimensions.x * frame.dimensions.y;
  return receivers[(u32(frame.physical.z) + 1u) * pixels + index] >> 29u;
}
`;

/** Shared Native writer for the compact 12/16 B/px planar receiver consumed above. */
export function sssrReceiverWriteWgsl(lobes: SssrLobeCount): string {
  return /* wgsl */ `
${SSSR_ROUGHNESS_ROUTING_WGSL}
fn sssr_write_oct_sign_not_zero(v: vec2f) -> vec2f {
  return vec2f(select(-1.0, 1.0, v.x >= 0.0), select(-1.0, 1.0, v.y >= 0.0));
}
fn sssr_pack_guide(guide: vec4f) -> u32 {
  let len_sq = dot(guide.xyz, guide.xyz);
  let n = select(vec3f(0.0, 0.0, 1.0), guide.xyz * inverseSqrt(max(len_sq, 1e-20)), len_sq > 1e-20);
  let denom = abs(n.x) + abs(n.y) + abs(n.z);
  var oct = n.xy / max(denom, 1e-20);
  if (n.z < 0.0) {
    oct = (vec2f(1.0) - abs(oct.yx)) * sssr_write_oct_sign_not_zero(oct);
  }
  let ox = u32(clamp(floor((oct.x * 0.5 + 0.5) * 2046.0 + 0.5), 0.0, 2046.0));
  let oy = u32(clamp(floor((oct.y * 0.5 + 0.5) * 2046.0 + 0.5), 0.0, 2046.0));
  let alpha = select(0.0, clamp(guide.w, 0.0, 1.0), guide.w > 0.0);
  let aq = u32(clamp(floor(sqrt(alpha) * 1023.0 + 0.5), 0.0, 1023.0));
  return ox | (oy << 11u) | (aq << 22u);
}
fn sssr_pack_rgb8e5_flags(rgb: vec3f, flags: u32) -> u32 {
  let flag_bits = (flags & 7u) << 29u;
  let c = clamp(rgb, vec3f(0.0), vec3f(65280.0));
  let max_c = max(c.r, max(c.g, c.b));
  if (!(max_c >= 5.9604644775e-8)) {
    return flag_bits;
  }
  var exp_shared = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  var denom = exp2(f32(exp_shared - 23));
  let max_m = i32(floor(max_c / denom + 0.5));
  if (max_m >= 256 && exp_shared < 31) {
    exp_shared += 1;
    denom *= 2.0;
  }
  let inv_denom = 1.0 / denom;
  let r = u32(clamp(floor(c.r * inv_denom + 0.5), 0.0, 255.0));
  let g = u32(clamp(floor(c.g * inv_denom + 0.5), 0.0, 255.0));
  let b = u32(clamp(floor(c.b * inv_denom + 0.5), 0.0, 255.0));
  return r | (g << 8u) | (b << 16u) | (u32(exp_shared) << 24u) | flag_bits;
}
fn sssr_write_receiver(index: u32, base: vec4f, coat: vec4f, response: vec4f, baseline: vec4f) {
  let pixels = settings.dimensions.x * settings.dimensions.y;
  let flags = u32(baseline.w) & 7u;
  reflection_receivers[index] = sssr_pack_guide(base);
  ${
    lobes === 2
      ? `if ((flags & 4u) != 0u) {
    reflection_receivers[pixels + index] = sssr_pack_guide(coat);
  }`
      : ""
  }
  let response_offset = pixels * ${lobes}u + index;
  let baseline_offset = pixels * ${lobes + 1}u + index;
  if ((flags & 6u) != 0u) {
    reflection_receivers[response_offset] = pack4x8unorm(clamp(response, vec4f(0.0), vec4f(1.0)));
    reflection_receivers[baseline_offset] = sssr_pack_rgb8e5_flags(baseline.rgb, flags);
  } else {
    reflection_receivers[baseline_offset] = flags << 29u;
  }
}
fn sssr_clear_receiver_flags(index: u32) {
  let pixels = settings.dimensions.x * settings.dimensions.y;
  reflection_receivers[pixels * ${lobes + 1}u + index] = 0u;
}
`;
}
