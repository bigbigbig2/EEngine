import { encodeFloat16 } from "../../core/Float16.js";

export type SssrProfile = "off" | "base" | "base-coat";
export type SssrLobeCount = 1 | 2;
export type SssrDiagnosticMode =
  "hit-confidence" | "history-acceptance" | "sampling" | "reprojection-reason" | "endpoint-length";
export type SssrSignalCaptureMode = "raw" | "reprojected";
export const SSSR_RECEIVER_ABI_VERSION = 2;

export function isSssrProfile(profile: SssrProfile | undefined): boolean {
  return profile === "base" || profile === "base-coat";
}

export function sssrReceiverStride(lobes: SssrLobeCount): number {
  if (lobes !== 1 && lobes !== 2) {
    throw new RangeError("SSSR receiver requires one or two lobes");
  }
  return 16 + 8 * lobes;
}
/** Indexed material sample pool. First P words map full pixels to sample+1;
 * zero is invalid. The remaining P records are one bounded pool for exact
 * exceptions and shared representatives, with no duplicate half/full payload.
 * Reserved capacity stays full rate until a proven admission bound exists. */
export function sssrReceiverBytes(pixels: number, lobes: SssrLobeCount): number {
  if (!Number.isSafeInteger(pixels) || pixels < 1 || pixels > 0xffffffff) {
    throw new RangeError("SSSR sample pool requires a complete pixel capacity");
  }
  return pixels * (4 + sssrReceiverStride(lobes));
}
export const SSSR_UNIFORM_BYTES = 544;
/** Scalar/vec2 storage layout, 24 bytes: pixel, reverse-Z, packed base/coat.
 * Exact identity is borrowed from current/previous full Native identity at the mapped pixel. */
export const SSSR_WORK_SURFACE_BYTES = 24;
export const SSSR_RAY_BYTES = 8;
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
  readonly rate: 1 | 2;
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
  reflectionResolution: "low-rate" | "full-rate" = "low-rate"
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
  if (reflectionResolution !== "low-rate" && reflectionResolution !== "full-rate") {
    throw new RangeError("SSSR requires an explicit fixed resolution");
  }
  const rate = reflectionResolution === "low-rate" ? 2 : 1;
  const workWidth = Math.ceil(width / rate);
  const workHeight = Math.ceil(height / rate);
  const workPixels = workWidth * workHeight;
  const tilesX = Math.ceil(workWidth / 8);
  const tilesY = Math.ceil(workHeight / 8);
  const tiles = tilesX * tilesY;
  const rayBytes = workPixels * SSSR_RAY_BYTES;
  const receiverBytes = sssrReceiverBytes(pixels, lobeCount);
  if (
    !Number.isSafeInteger(pixels) ||
    pixels > 0xffffffff ||
    Math.max(receiverBytes, workPixels * SSSR_WORK_SURFACE_BYTES, rayBytes) >
      Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)
  ) {
    throw new RangeError("SSSR full receiver/ray identity exceeds storage binding capacity");
  }
  const groupLimit = limits.maxComputeWorkgroupsPerDimension;
  if (tilesX > groupLimit || tilesY > groupLimit || Math.ceil(pixels / 64) > groupLimit * groupLimit) {
    throw new RangeError("SSSR dispatch exceeds two-dimensional capacity");
  }
  if (
    limits.maxStorageTexturesPerShaderStage < 2 ||
    limits.maxStorageBuffersPerShaderStage < 7 ||
    limits.maxSampledTexturesPerShaderStage < 10 ||
    limits.maxComputeWorkgroupStorageSize < 1600 ||
    limits.maxComputeInvocationsPerWorkgroup < 64 ||
    limits.maxComputeWorkgroupSizeX < 64 ||
    limits.maxComputeWorkgroupSizeY < 8 ||
    limits.maxUniformBufferBindingSize < SSSR_UNIFORM_BYTES ||
    limits.maxTextureDimension2D < 128
  ) {
    throw new RangeError(
      "SSSR complete profile requires two storage textures, seven buffers, ten sampled textures and 1600 B shared memory"
    );
  }
  const mipCount = Math.min(7, Math.floor(Math.log2(Math.max(width, height))) + 1);
  let depthBytes = mipCount === 1 ? 4 : 0;
  for (let mip = 1; mip < mipCount; mip++) {
    depthBytes += 4 * Math.max(1, width >> mip) * Math.max(1, height >> mip);
  }
  // Per lobe: two RGBA16F radiance + two RGBA16F statistics histories (32B/work).
  // Shared: two 24B work surfaces, raw+temporal RGBA16F (16), ray length (4), rays (8).
  // Output stays full rate. No tile averages, full-rate geometry history or radiance copies.
  const ownedBytes =
    (32 * lobeCount + 76) * workPixels +
    8 * pixels +
    depthBytes +
    SSSR_NOISE_BYTES +
    SSSR_UNIFORM_BYTES * lobeCount +
    20;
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

/** Indexed interleaved half-vec4 samples; canonical input has sixteen fields.
 * Alpha is shared across stages, flags are exact and never carry an ID. */
export function packSssrReceiver(
  values: readonly number[],
  target: Uint32Array,
  pixel = 0,
  lobes: SssrLobeCount = 2
): void {
  const wordsPerPixel = sssrReceiverStride(lobes) / 4;
  const pixels = target.length / (1 + wordsPerPixel);
  if (
    values.length !== 16 ||
    !Number.isInteger(pixels) ||
    !Number.isSafeInteger(pixel) ||
    pixel < 0 ||
    pixel >= pixels
  ) {
    throw new RangeError("SSSR receiver requires sixteen values, an indexed pool and a valid pixel");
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
  for (let pair = 0; pair < 8; pair++) {
    const block = pair >> 1;
    if (lobes === 1 && block === 1) {
      continue;
    }
    const region = block - Number(lobes === 1 && block > 1);
    target[pixels + pixel * wordsPerPixel + region * 2 + (pair & 1)] =
      encodeFloat16(values[pair * 2]!) | (encodeFloat16(values[pair * 2 + 1]!) << 16);
  }
  target[pixel] = pixel + 1;
}

export const SSSR_WORK_SURFACE_WGSL = /* wgsl */ `
struct SssrWorkSurface {
  pixel: u32,
  z: f32,
  base: vec2u,
  coat: vec2u,
}
`;

export const SSSR_RECEIVER_WGSL = /* wgsl */ `
struct SssrReceiver {
  base: vec4f,
  coat: vec4f,
  response: vec4f,
  baseline: vec4f,
}
fn sssr_unpack4(a: u32, b: u32) -> vec4f {
  return vec4f(unpack2x16float(a), unpack2x16float(b));
}
fn sssr_receiver_address(index: u32) -> u32 {
  let pixels = frame.dimensions.x * frame.dimensions.y;
  if (index >= pixels || receivers[index] == 0u || receivers[index] > pixels) {
    return 0u;
  }
  return pixels + (receivers[index] - 1u) * (4u + 2u * u32(frame.physical.z));
}
fn sssr_receiver(index: u32) -> SssrReceiver {
  let offset = sssr_receiver_address(index);
  if (offset == 0u) {
    return SssrReceiver(vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
  }
  let lobes = u32(frame.physical.z);
  let response = offset + 2u * lobes;
  let baseline = response + 2u;
  let base = sssr_unpack4(receivers[offset], receivers[offset + 1u]);
  var coat = vec4f(base.xyz, 1.0);
  if (lobes == 2u) {
    coat = sssr_unpack4(receivers[offset + 2u], receivers[offset + 3u]);
  }
  return SssrReceiver(
    base, coat,
    sssr_unpack4(receivers[response], receivers[response + 1u]),
    sssr_unpack4(receivers[baseline], receivers[baseline + 1u]));
}
fn sssr_receiver_guide(index: u32, lobe: u32) -> vec4f {
  let sample = sssr_receiver_address(index);
  if (sample == 0u) { return vec4f(0.0); }
  let offset = sample + min(lobe, u32(frame.physical.z) - 1u) * 2u;
  return sssr_unpack4(receivers[offset], receivers[offset + 1u]);
}
fn sssr_receiver_flags(index: u32) -> u32 {
  let sample = sssr_receiver_address(index);
  if (sample == 0u) { return 0u; }
  return u32(unpack2x16float(receivers[sample + u32(frame.physical.z) * 2u + 3u]).y);
}
`;

/** Shared Native writer for the four packed vec4 blocks consumed above. */
export function sssrReceiverWriteWgsl(lobes: SssrLobeCount, lowRate = false): string {
  return /* wgsl */ `
${SSSR_ROUGHNESS_ROUTING_WGSL}
fn sssr_write_receiver(index: u32, base: vec4f, coat: vec4f, response: vec4f, baseline: vec4f) {
  let pixels = settings.dimensions.x * settings.dimensions.y;
  let offset = pixels + index * ${4 + 2 * lobes}u;
  reflection_receivers[offset] = pack2x16float(base.xy);
  reflection_receivers[offset + 1u] = pack2x16float(base.zw);
  ${
    lobes === 2
      ? `reflection_receivers[offset + 2u] = pack2x16float(coat.xy);
  reflection_receivers[offset + 3u] = pack2x16float(coat.zw);`
      : ""
  }
  let response_offset = offset + ${lobes * 2}u;
  reflection_receivers[response_offset] = pack2x16float(response.xy);
  reflection_receivers[response_offset + 1u] = pack2x16float(response.zw);
  let baseline_offset = response_offset + 2u;
  reflection_receivers[baseline_offset] = pack2x16float(baseline.xy);
  reflection_receivers[baseline_offset + 1u] = pack2x16float(baseline.zw);
  reflection_receivers[index] = index + 1u;
  ${lowRate ? `// This payload is the same material sample used by the four resolved HDR pixels.
  reflection_receivers[index + 1u] = index + 1u;
  reflection_receivers[index + settings.dimensions.x] = index + 1u;
  reflection_receivers[index + settings.dimensions.x + 1u] = index + 1u;` : ""}
}
`;
}
