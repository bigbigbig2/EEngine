import { VSM_MAX_CLIP_LEVELS } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_WORK_WGSL } from "../../gpu/GpuVsmAdmissionAbi.js";
import { VSM_PAGE_FLAG_DYNAMIC_ONLY } from "./vsm_foliage_wpo.js";
const VSM_PAGE_QUAD_HEADER = /* wgsl */ `
struct Constants {
  light_view: mat4x4f,
  clip_origin_extent: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  dimensions: vec4u, // pages/axis, page size, border, atlas dimension
  control: vec4u,    // generation, work capacity, caster capacity, resident slots
};
${VSM_PAGE_WORK_WGSL}
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read> allocation: VsmAllocation;
const corners = array<vec2f, 6>(
  vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(0.0, 1.0),
  vec2f(0.0, 1.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0));
`;
export const VSM_ATLAS_PAGE_CLEAR_WGSL = /* wgsl */ `
${VSM_PAGE_QUAD_HEADER}
@vertex fn clear_page(@builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) record_index: u32) -> @builtin(position) vec4f {
  if (record_index >= min(allocation.written, constants.control.w)) { return vec4f(2.0); }
  let record = allocation.records[record_index];
  if (record.generation != constants.control.x || (record.flags & 2u) == 0u ||
      record.slot >= constants.control.w) { return vec4f(2.0); }
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let slots_per_axis = max(1u, constants.dimensions.w / pitch);
  let origin = vec2f(f32((record.slot % slots_per_axis) * pitch),
    f32((record.slot / slots_per_axis) * pitch));
  let texel = origin + corners[vertex_index] * f32(pitch);
  let extent = f32(constants.dimensions.w);
  return vec4f(texel.x / extent * 2.0 - 1.0,
    1.0 - texel.y / extent * 2.0, 0.0, 1.0);
}
@fragment fn clear_depth() -> @builtin(frag_depth) f32 { return 0.0; }
`;
/** Clears ONLY static-dirty pages (bit 5 == 0) inside staticAtlasDepth. */
export const VSM_ATLAS_STATIC_PAGE_CLEAR_WGSL = /* wgsl */ `
${VSM_PAGE_QUAD_HEADER}
@vertex fn clear_page(@builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) record_index: u32) -> @builtin(position) vec4f {
  if (record_index >= min(allocation.written, constants.control.w)) { return vec4f(2.0); }
  let record = allocation.records[record_index];
  if (record.generation != constants.control.x || (record.flags & 2u) == 0u ||
      (record.flags & ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u) != 0u ||
      record.slot >= constants.control.w) { return vec4f(2.0); }
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let slots_per_axis = max(1u, constants.dimensions.w / pitch);
  let origin = vec2f(f32((record.slot % slots_per_axis) * pitch),
    f32((record.slot / slots_per_axis) * pitch));
  let texel = origin + corners[vertex_index] * f32(pitch);
  let extent = f32(constants.dimensions.w);
  return vec4f(texel.x / extent * 2.0 - 1.0,
    1.0 - texel.y / extent * 2.0, 0.0, 1.0);
}
@fragment fn clear_depth() -> @builtin(frag_depth) f32 { return 0.0; }
`;
/** Copies cached static depth from staticAtlasDepth into atlasDepth for all dirty pages. */
export const VSM_ATLAS_RESTORE_STATIC_WGSL = /* wgsl */ `
${VSM_PAGE_QUAD_HEADER}
@group(0) @binding(2) var static_atlas: texture_depth_2d;
@vertex fn restore_page(@builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) record_index: u32) -> @builtin(position) vec4f {
  if (record_index >= min(allocation.written, constants.control.w)) { return vec4f(2.0); }
  let record = allocation.records[record_index];
  if (record.generation != constants.control.x || (record.flags & 2u) == 0u ||
      record.slot >= constants.control.w) { return vec4f(2.0); }
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let slots_per_axis = max(1u, constants.dimensions.w / pitch);
  let origin = vec2f(f32((record.slot % slots_per_axis) * pitch),
    f32((record.slot / slots_per_axis) * pitch));
  let texel = origin + corners[vertex_index] * f32(pitch);
  let extent = f32(constants.dimensions.w);
  return vec4f(texel.x / extent * 2.0 - 1.0,
    1.0 - texel.y / extent * 2.0, 0.0, 1.0);
}
@fragment fn restore_depth(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
  return textureLoad(static_atlas, vec2i(pos.xy), 0);
}
`;

/**
 * Flushes 32-bit atomicMax SW rasterized dirty page depths into a depth32float
 * VSM atlas. Used both as a fused clear+flush pass (depthCompare: "always",
 * writing 0.0 for untouched or overflow pages) and as a monotonic multi-chunk
 * merge pass (depthCompare: "greater").
 */
export const VSM_ATLAS_SW_FLUSH_WGSL = /* wgsl */ `
${VSM_PAGE_QUAD_HEADER}
@group(0) @binding(2) var<storage, read> sw_depth: array<u32>;
// x = layer word offset, y = sw_page_capacity, z = skip dynamic-only (1 = static pass), w = skip overflow pages (1 = greater merge)
@group(0) @binding(3) var<uniform> flush_params: vec4u;

struct SwFlushVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) page_index: u32,
  @location(1) local_texel: vec2f,
};

@vertex fn flush_sw_page(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) record_index: u32
) -> SwFlushVertex {
  var output: SwFlushVertex;
  output.position = vec4f(2.0);
  output.page_index = 0xffffffffu;
  output.local_texel = vec2f(0.0);
  if (record_index >= min(allocation.written, constants.control.w)) {
    return output;
  }
  if (flush_params.w != 0u && record_index >= flush_params.y) {
    return output;
  }
  let record = allocation.records[record_index];
  if (record.generation != constants.control.x || (record.flags & 2u) == 0u ||
      record.slot >= constants.control.w) {
    return output;
  }
  if (flush_params.z != 0u && (record.flags & ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u) != 0u) {
    return output;
  }
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let slots_per_axis = max(1u, constants.dimensions.w / pitch);
  let origin = vec2f(
    f32((record.slot % slots_per_axis) * pitch),
    f32((record.slot / slots_per_axis) * pitch)
  );
  let local_texel = corners[vertex_index] * f32(pitch);
  let texel = origin + local_texel;
  let extent = f32(constants.dimensions.w);
  output.position = vec4f(
    texel.x / extent * 2.0 - 1.0,
    1.0 - texel.y / extent * 2.0,
    0.0,
    1.0
  );
  output.page_index = record_index;
  output.local_texel = local_texel;
  return output;
}

@fragment fn flush_sw_depth(input: SwFlushVertex) -> @builtin(frag_depth) f32 {
  if (input.page_index >= flush_params.y) {
    return 0.0;
  }
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let lx = min(u32(max(input.local_texel.x, 0.0)), pitch - 1u);
  let ly = min(u32(max(input.local_texel.y, 0.0)), pitch - 1u);
  let index = flush_params.x + input.page_index * (pitch * pitch) + ly * pitch + lx;
  return bitcast<f32>(sw_depth[index]);
}
`;

/**
 * Separated-mode composed pass restore: copies cached staticAtlasDepth and
 * merges dynamic-layer SW rasterized depth via max() in one single quad pass.
 */
export const VSM_ATLAS_RESTORE_STATIC_SW_WGSL = /* wgsl */ `
${VSM_PAGE_QUAD_HEADER}
@group(0) @binding(2) var static_atlas: texture_depth_2d;
@group(0) @binding(3) var<storage, read> sw_depth: array<u32>;
// x = dynamic layer word offset, y = sw_page_capacity, z = 0, w = 0
@group(0) @binding(4) var<uniform> flush_params: vec4u;

struct RestoreSwVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) page_index: u32,
  @location(1) local_texel: vec2f,
};

@vertex fn restore_page(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) record_index: u32
) -> RestoreSwVertex {
  var output: RestoreSwVertex;
  output.position = vec4f(2.0);
  output.page_index = 0xffffffffu;
  output.local_texel = vec2f(0.0);
  if (record_index >= min(allocation.written, constants.control.w)) {
    return output;
  }
  let record = allocation.records[record_index];
  if (record.generation != constants.control.x || (record.flags & 2u) == 0u ||
      record.slot >= constants.control.w) {
    return output;
  }
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let slots_per_axis = max(1u, constants.dimensions.w / pitch);
  let origin = vec2f(
    f32((record.slot % slots_per_axis) * pitch),
    f32((record.slot / slots_per_axis) * pitch)
  );
  let local_texel = corners[vertex_index] * f32(pitch);
  let texel = origin + local_texel;
  let extent = f32(constants.dimensions.w);
  output.position = vec4f(
    texel.x / extent * 2.0 - 1.0,
    1.0 - texel.y / extent * 2.0,
    0.0,
    1.0
  );
  output.page_index = record_index;
  output.local_texel = local_texel;
  return output;
}

@fragment fn restore_depth(input: RestoreSwVertex) -> @builtin(frag_depth) f32 {
  let static_depth = textureLoad(static_atlas, vec2i(input.position.xy), 0);
  if (input.page_index >= flush_params.y) {
    return static_depth;
  }
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let lx = min(u32(max(input.local_texel.x, 0.0)), pitch - 1u);
  let ly = min(u32(max(input.local_texel.y, 0.0)), pitch - 1u);
  let index = flush_params.x + input.page_index * (pitch * pitch) + ly * pitch + lx;
  let sw_dyn_depth = bitcast<f32>(sw_depth[index]);
  return max(static_depth, sw_dyn_depth);
}
`;
