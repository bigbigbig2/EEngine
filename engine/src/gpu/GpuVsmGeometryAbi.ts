import { VSM_PAGE_WORK_WGSL } from "./GpuVsmAdmissionAbi.js";
import { VSM_PAGE_SIZE, VSM_BORDER } from "./GpuVsmProjectionAbi.js";

/** Bounded frame-local source chunks; no persistent geometry cache. */
export const VSM_SOURCE_VERTICES = 256;
export const VSM_SOURCE_TRIANGLES = 128;
export const VSM_SOURCE_MESHLET_WORDS = 10;
/** Bit 31 of per-raster-class attribute flags: program === null (opaque, SW-raster eligible). */
export const VSM_ATTRIBUTE_OPAQUE_SW_BIT = 0x80000000;
/** Unclamped page-local texel span cap for 24.8 fixed-point SW raster (guarantees zero i32 edge overflow). */
export const VSM_SW_RASTER_MAX_SPAN_TEXELS = 32;
/** Clamped texel bbox area cap per triangle in Compute SW raster to bound warp divergence. */
export const VSM_SW_RASTER_MAX_BBOX_AREA = 256;
export const VSM_RASTER_STATUS_BYTES = 256;
export const VSM_RASTER_STATUS_LIVE_BYTES = 48;
export const VSM_RASTER_STATUS_STATIC_DIRTY_PAGES_OFFSET = 56;
export const VSM_RASTER_STATUS_DYNAMIC_ONLY_PAGES_OFFSET = 60;
export const VSM_RASTER_STATUS_STATIC_TRIANGLES_OFFSET = 64;
export const VSM_RASTER_STATUS_DYNAMIC_TRIANGLES_OFFSET = 68;
export const VSM_RASTER_STATUS_SW_INCIDENCES_OFFSET = 72;
export const VSM_RASTER_STATUS_HW_INCIDENCES_OFFSET = 76;
export const VSM_CHUNK_SETTINGS_BYTES = 64;
export const VSM_RASTER_STATUS_WGSL = /* wgsl */ `
struct VsmRasterStatus {
  failure: atomic<u32>,
  expected_chunks: u32,
  completed_chunks: atomic<u32>,
  generation: u32,
  source_generation: u32,
  dirty_count: u32,
  source_count: u32,
  vertices: atomic<u32>,
  triangles: atomic<u32>,
  incidences: atomic<u32>,
  rejected_triangles: atomic<u32>,
  incidence_high: atomic<u32>,
  candidate_incidences: atomic<u32>,
  candidate_high: atomic<u32>,
  static_dirty_pages: u32,
  dynamic_only_pages: u32,
  static_triangles: atomic<u32>,
  dynamic_triangles: atomic<u32>,
  sw_incidences: atomic<u32>,
  hw_incidences: atomic<u32>,
  // R2.08: Per-dirty-page bitmask (up to 1024 pages/wave, bytes 80..207 inside 256 B status)
  // recording which pages actually received >= 1 dynamic-layer triangle this frame.
  dynamic_page_mask: array<atomic<u32>, 32>,
}
`;
export const VSM_RASTER_COMPLETION_WGSL = VSM_RASTER_STATUS_WGSL.replaceAll("atomic<u32>", "u32");

export function planVsmGeometryChunks(
  workCapacity: number,
  pageCapacity: number,
  maxBytes: number,
  vertexVectors = 1,
  bins = 1,
  maxSourcesPerChunk = 65535
) {
  if (
    ![workCapacity, pageCapacity, maxBytes, vertexVectors, bins, maxSourcesPerChunk].every(Number.isSafeInteger) ||
    workCapacity < 1 ||
    workCapacity > 0xffffffff ||
    pageCapacity < 1 ||
    pageCapacity > 2048 ||
    maxBytes < 1 ||
    vertexVectors < 1 ||
    vertexVectors > 8 ||
    bins < 1 ||
    bins > 65535 ||
    maxSourcesPerChunk < 1 ||
    maxSourcesPerChunk > 65535
  ) {
    throw new RangeError("VSM geometry requires bounded source/page/attribute capacities");
  }
  const pageWords = Math.ceil(pageCapacity / 32);
  const sourceStride = VSM_SOURCE_MESHLET_WORDS * 4;
  // VsmSourcePages: nonempty_pairs (1) + hw_tri_count (1) + hw_tri_mask[4] (4) + bits[pageWords]
  const maskStride = (pageWords + 6) * 4;
  const perSource = sourceStride + maskStride + bins * 16;
  const chunkSize = Math.min(
    workCapacity,
    maxSourcesPerChunk,
    Math.floor(maxBytes / perSource),
    Math.floor(0xffffffff / (VSM_SOURCE_TRIANGLES * pageCapacity)),
    Math.floor(0xffffffff / bins)
  );
  if (chunkSize < 1 || chunkSize * VSM_SOURCE_TRIANGLES * pageCapacity > 0xffffffff) {
    throw new RangeError("VSM scratch cannot hold even one complete source meshlet");
  }
  return Object.freeze({
    chunkSize,
    chunkCount: Math.ceil(workCapacity / chunkSize),
    sourceBytes: chunkSize * sourceStride,
    sourceStride,
    vertexVectors,
    pageWords,
    maskStride,
    streamBytes: chunkSize * maskStride,
    indexBytes: chunkSize * bins * 16
  });
}

/**
 * R3 compact chunk planner: each visible meshlet belongs to exactly one raster bin,
 * so `indices` needs only `chunkSize * 16` bytes total (instead of `chunkSize * bins * 16`)
 * and 2D workgroup dispatch removes the obsolete 65,535 1D chunk cap.
 */
export function planVsmCompactGeometryChunks(
  workCapacity: number,
  pageCapacity: number,
  maxBytes: number,
  vertexVectors = 1,
  bins = 1,
  maxSourcesPerChunk = 524288
) {
  if (
    ![workCapacity, pageCapacity, maxBytes, vertexVectors, bins, maxSourcesPerChunk].every(Number.isSafeInteger) ||
    workCapacity < 1 ||
    workCapacity > 0xffffffff ||
    pageCapacity < 1 ||
    pageCapacity > 2048 ||
    maxBytes < 1 ||
    vertexVectors < 1 ||
    vertexVectors > 8 ||
    bins < 1 ||
    bins > 65535 ||
    maxSourcesPerChunk < 1 ||
    maxSourcesPerChunk > 0xffffffff
  ) {
    throw new RangeError("VSM geometry requires bounded source/page/attribute capacities");
  }
  const pageWords = Math.ceil(pageCapacity / 32);
  const sourceStride = VSM_SOURCE_MESHLET_WORDS * 4;
  const maskStride = (pageWords + 6) * 4;
  const perSource = sourceStride + maskStride + 16;
  const chunkSize = Math.min(
    workCapacity,
    maxSourcesPerChunk,
    Math.floor(maxBytes / perSource),
    Math.floor(0xffffffff / (VSM_SOURCE_TRIANGLES * pageCapacity)),
    Math.floor(0xffffffff / bins)
  );
  if (chunkSize < 1 || chunkSize * VSM_SOURCE_TRIANGLES * pageCapacity > 0xffffffff) {
    throw new RangeError("VSM scratch cannot hold even one complete source meshlet");
  }
  return Object.freeze({
    chunkSize,
    chunkCount: Math.ceil(workCapacity / chunkSize),
    sourceBytes: chunkSize * sourceStride,
    sourceStride,
    vertexVectors,
    pageWords,
    maskStride,
    streamBytes: chunkSize * maskStride,
    indexBytes: chunkSize * 16
  });
}

export interface VsmSwRasterPlan {
  readonly enabled: boolean;
  readonly swPageCapacity: number;
  readonly pitch: number;
  readonly pageTexels: number;
  readonly layers: number;
  readonly layerStrideWords: number;
  readonly bufferBytes: number;
}

/**
 * Plans the transient L2-resident 32-bit atomicMax SW depth page pool inside
 * the caller's bounded scratch budget. Dirty pages with index >= swPageCapacity
 * (or when budget is too small to hold even one page) fall back cleanly to HW.
 */
export function planVsmSwRasterCapacity(
  pageCapacity: number,
  pageSize: number,
  border: number,
  separated: boolean,
  maxSwBytes: number,
  maxStorageBufferBindingSize: number
): VsmSwRasterPlan {
  const pitch = pageSize + border * 2;
  const pageTexels = pitch * pitch;
  const layers = separated ? 2 : 1;
  const bytesPerPage = layers * pageTexels * 4;
  const budget = Math.min(Math.max(0, maxSwBytes), maxStorageBufferBindingSize);
  const swPageCapacity =
    pageCapacity > 0 && bytesPerPage > 0
      ? Math.min(pageCapacity, Math.floor(budget / bytesPerPage))
      : 0;
  if (swPageCapacity < 1) {
    return Object.freeze({
      enabled: false,
      swPageCapacity: 0,
      pitch,
      pageTexels,
      layers,
      layerStrideWords: 0,
      bufferBytes: 16
    });
  }
  const layerStrideWords = separated ? swPageCapacity * pageTexels : 0;
  return Object.freeze({
    enabled: true,
    swPageCapacity,
    pitch,
    pageTexels,
    layers,
    layerStrideWords,
    bufferBytes: layers * swPageCapacity * pageTexels * 4
  });
}

/** One shared directional scratch plan for pre-HPB pairing and actual raster.
 * A raster class contributes two cull bins, doubled in separated mode. */
export const VSM_DIRECTIONAL_RASTER_MAX_BYTES = 48 * 1024 * 1024;
export function planVsmDirectionalRasterScratch(
  rasterClasses: readonly { readonly program: unknown; readonly frameInputs: { readonly byteLength: number } }[],
  pageCapacity: number,
  separated: boolean,
  maxBytes: number,
  limits: Pick<GPUSupportedLimits, "minUniformBufferOffsetAlignment" | "maxStorageBufferBindingSize">
) {
  const copies = separated ? 4 : 2;
  const bins = rasterClasses.length * copies;
  const statesBytes = Math.ceil((bins * 5) / 4) * 16 + 16;
  const baseFixedBytes = statesBytes + Math.max(16, rasterClasses.length * 4) + 80 +
    rasterClasses.reduce((bytes, route) => bytes + copies *
      (16 + (route.program ? Math.max(16, route.frameInputs.byteLength) : 0)), 0);
  const swFlushParamsBytes = limits.minUniformBufferOffsetAlignment * 4;
  const swMaxBudget = Math.floor(Math.max(0, maxBytes - baseFixedBytes - swFlushParamsBytes - 8192) * 0.5);
  const swPlan = planVsmSwRasterCapacity(pageCapacity, VSM_PAGE_SIZE, VSM_BORDER,
    separated, swMaxBudget, limits.maxStorageBufferBindingSize);
  return { statesBytes, baseFixedBytes, swFlushParamsBytes, swPlan };
}

export function vsmGeometryWgsl(vertexVectors: number, pageWords = 1): string {
  return /* wgsl */ `
struct VsmPreparedMeshlet {
  counts: vec2u,
  material: u32,
  raster_bin: u32,
  flags: u32,
  attributes: u32,
  source_slot: u32,
  reserved: u32,
  instance_slot: u32,
  descriptor_slot: u32,
}
struct VsmSourcePages {
  nonempty_pairs: u32,
  hw_tri_count: u32,
  hw_tri_mask: array<u32, 4>,
  bits: array<u32, ${pageWords}>,
}
struct VsmSourceRange {
  meshlet: u32,
  begin: u32,
  end: u32,
  reserved: u32,
}
struct VsmTrianglePage {
  meshlet: u32,
  triangle: u32,
  page: u32,
}
${VSM_RASTER_STATUS_WGSL}
struct VsmChunkSettings {
  chunk: vec4u,
  source: vec4u,
  source_payload: vec4u,
  control: vec4u,
}
${VSM_PAGE_WORK_WGSL}
`;
}
