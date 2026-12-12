import { screenSpaceReflectionRate, type ScreenSpaceReflectionResolution } from "./ScreenSpaceReflectionsSettings.js";
import { DEFERRED_OCT_CODEC_WGSL } from "../../shaders/deferred_surface_read.js";

export type SssrProfile = "off" | "base" | "base-coat";
export type SssrLobeCount = 1 | 2;
export type SssrDiagnosticMode =
  "hit-confidence" | "history-acceptance" | "sampling" | "reprojection-reason" | "endpoint-length";
export type SssrSignalCaptureMode = "raw" | "reprojected";

export function isSssrProfile(profile: SssrProfile | undefined): boolean {
  return profile === "base" || profile === "base-coat";
}

/** Uniform frame buffer: 6 vec4 headers (96 B) + 8 mat4x4f (512 B) = 608 B. */
export const SSSR_UNIFORM_BYTES = 608;
/** Wave 3 compact 16 B work surface (down from 24 B, -7.91 MiB @ 1080p):
 *  pixel (u32), z (f32), packed_normal (u32 oct16), packed_meta (u32: f16 alpha | lobe | motion_valid | eligible). */
export const SSSR_WORK_SURFACE_BYTES = 16;
/** World-SDF fallback queue item (active SSSR roughness range r < sssrMaxRoughness = 0.35):
 * origin(12) + packedTile(4) + dir(12) + maskAlpha(4) = 32 B. */
export const SSSR_MIRROR_ITEM_BYTES = 32;
export const SSSR_MIRROR_QUEUE_MAX = 4096;

/** Dynamic mirror-miss queue capacity (covers full 1x1 smooth/glossy mirror surfaces and 1/2 checkerboard
 * glossy surfaces @ 1080p with zero workgroup-boundary truncation within the <42 MiB owned working-set ceiling). */
export function sssrMirrorQueueCapacity(tiles: number): number {
  return Math.min(Math.max(SSSR_MIRROR_QUEUE_MAX, Math.floor(tiles * 10.5)), 85680);
}
export const SSSR_COUNT_BYTES = 16;
export const SSSR_TRACE_ARGS_BYTES = 16;
export const SSSR_SPARSE_DENOISE_ARGS_OFFSET = 16;
export const SSSR_TRACE_RAYS_ARGS_OFFSET = 32;
export const SSSR_INDIRECT_ARGS_BYTES = 48;
export const SSSR_MAX_DEPTH_MIPS = 7;
export const SSSR_NOISE_BYTES = 819200;
export const SSSR_SOURCE_REVISION = "c6efa6bf7f2027b3ec94f28578bb5965eabb9e55";

export const SSSR_INDIRECT_LAYOUT_WGSL = /* wgsl */ `
struct SssrIndirectWork {
  mirror_args: vec4u,
  denoise_args: vec4u,
  trace_args: vec4u,
}
`;

export const SSSR_ROUGHNESS_ROUTING_WGSL = /* wgsl */ `
fn sssr_roughness_weight(alpha: f32, maximum_alpha: f32) -> f32 {
  return 1.0 - smoothstep(maximum_alpha * (81.0 / 121.0), maximum_alpha, alpha);
}
`;

/** Compact 16 B unified single-lobe work surface shared by Refl/Trace, Refl/Denoise, and Pass 2B composite. */
export const SSSR_WORK_SURFACE_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}

struct SssrWorkSurface {
  pixel: u32,
  z: f32,
  packed_normal: u32,
  packed_meta: u32,
}

fn sssr_pack_work_meta_tagged(
  alpha: f32,
  lobe: u32,
  motion_valid: bool,
  eligible: bool,
  traced: bool,
  frame_tag: u32
) -> u32 {
  let a16 = pack2x16float(vec2f(clamp(alpha, 0.0, 1.0), 0.0)) & 0xffffu;
  return a16 |
    ((lobe & 1u) << 16u) |
    select(0u, 0x20000u, motion_valid) |
    select(0u, 0x40000u, eligible) |
    select(0u, 0x80000u, traced) |
    ((frame_tag & 0xfffu) << 20u);
}

fn sssr_pack_work_meta_traced(alpha: f32, lobe: u32, motion_valid: bool, eligible: bool, traced: bool) -> u32 {
  return sssr_pack_work_meta_tagged(alpha, lobe, motion_valid, eligible, traced, 0u);
}

fn sssr_pack_work_meta(alpha: f32, lobe: u32, motion_valid: bool, eligible: bool) -> u32 {
  return sssr_pack_work_meta_tagged(alpha, lobe, motion_valid, eligible, true, 0u);
}

fn sssr_work_eligible(surface: SssrWorkSurface) -> bool {
  return (surface.packed_meta & 0x40000u) != 0u;
}

fn sssr_work_eligible_tagged(surface: SssrWorkSurface, expected_tag: u32) -> bool {
  return (surface.packed_meta & 0x40000u) != 0u &&
    (expected_tag == 0u || ((surface.packed_meta >> 20u) == expected_tag));
}

fn sssr_work_traced(surface: SssrWorkSurface) -> bool {
  return (surface.packed_meta & 0x80000u) != 0u;
}

fn sssr_work_lobe(surface: SssrWorkSurface) -> u32 {
  return (surface.packed_meta >> 16u) & 1u;
}

fn sssr_work_motion_valid(surface: SssrWorkSurface) -> bool {
  return (surface.packed_meta & 0x20000u) != 0u;
}

fn sssr_work_alpha(surface: SssrWorkSurface) -> f32 {
  return unpack2x16float(surface.packed_meta & 0xffffu).x;
}

fn sssr_work_normal(surface: SssrWorkSurface) -> vec3f {
  return deferred_oct_decode(unpack2x16snorm(surface.packed_normal));
}
`;

export const SSSR_MIRROR_ITEM_WGSL = /* wgsl */ `
struct SssrMirrorItem {
  origin: vec3f,
  packed_tile: u32,
  direction: vec3f,
  mask_alpha: u32,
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
  readonly lobeCount: 1;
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
  readonly mirrorQueueCapacity: number;
  readonly mipCount: number;
  readonly depthBytes: number;
  readonly receiverBytes: number;
  readonly rayBytes: number;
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
  _lobeCount: SssrLobeCount = 1,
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
  const pixels = width * height;
  const rate = screenSpaceReflectionRate(reflectionResolution);
  const workWidth = Math.ceil(width / rate);
  const workHeight = Math.ceil(height / rate);
  const workPixels = workWidth * workHeight;
  const tilesX = Math.ceil(workWidth / 8);
  const tilesY = Math.ceil(workHeight / 8);
  const tiles = tilesX * tilesY;
  const mirrorQueueCapacity = sssrMirrorQueueCapacity(tiles);
  const mirrorQueueBytes = mirrorQueueCapacity * SSSR_MIRROR_ITEM_BYTES;
  if (
    !Number.isSafeInteger(pixels) ||
    pixels > 0xffffffff ||
    Math.max(workPixels * SSSR_WORK_SURFACE_BYTES, mirrorQueueBytes) >
      Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)
  ) {
    throw new RangeError("SSSR work surface exceeds storage binding capacity");
  }
  const groupLimit = limits.maxComputeWorkgroupsPerDimension;
  if (
    Math.ceil(width / 8) > groupLimit ||
    Math.ceil(height / 8) > groupLimit ||
    Math.ceil(workPixels / 64) > groupLimit * groupLimit ||
    groupLimit < 16
  ) {
    throw new RangeError("SSSR dispatch exceeds two-dimensional capacity");
  }
  if (
    limits.maxStorageTexturesPerShaderStage < 4 ||
    limits.maxStorageBuffersPerShaderStage < 8 ||
    limits.maxSampledTexturesPerShaderStage < 12 ||
    limits.maxComputeWorkgroupStorageSize < 2560 ||
    limits.maxComputeInvocationsPerWorkgroup < 64 ||
    limits.maxComputeWorkgroupSizeX < 64 ||
    limits.maxComputeWorkgroupSizeY < 8 ||
    limits.maxUniformBufferBindingSize < SSSR_UNIFORM_BYTES ||
    limits.maxTextureDimension2D < 128
  ) {
    throw new RangeError(
      "Unified Reflections require four storage textures, eight storage buffers, twelve sampled textures and 2560 B shared memory"
    );
  }
  const mipCount = Math.min(SSSR_MAX_DEPTH_MIPS, Math.floor(Math.log2(Math.max(width, height))) + 1);
  // Wave 3 + V2-W3 single-lobe half-res footprint:
  //   - 2 x history_radiance (rgba16float 8 B) + 2 x history_statistics (rgba16float 8 B) = 32 B/workPx
  //   - raw (rgba16float 8 B) + ray_length (r16float 2 B) = 10 B/workPx
  //   - 2 x work_surface (16 B) + compacted trace_queue (4 B) = 36 B/workPx
  //   Total: 78 B/workPx (~39.8 MiB @ 1080p half-res < 42 MiB ceiling).
  const ownedBytes =
    78 * workPixels +
    4 * tiles +
    mirrorQueueBytes +
    SSSR_NOISE_BYTES +
    SSSR_UNIFORM_BYTES +
    SSSR_COUNT_BYTES +
    SSSR_INDIRECT_ARGS_BYTES;
  const activeBytes =
    ownedBytes + (debug ? 4 * workPixels : 0) + (signalCapture ? 8 * workPixels : 0);
  if (activeBytes > resolveSssrMemorySettings(memory).maxBytes) {
    throw new RangeError("SSSR active working set exceeds its memory ceiling");
  }
  return Object.freeze({
    lobeCount: 1,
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
    mirrorQueueCapacity,
    mipCount,
    depthBytes: 0,
    receiverBytes: 0,
    rayBytes: mirrorQueueBytes,
    activeBytes,
    ownedBytes
  });
}
