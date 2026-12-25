import { VSM_MAX_CLIP_LEVELS } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_WORK_WGSL } from "../../gpu/GpuVsmAdmissionAbi.js";
import { VSM_RASTER_COMPLETION_WGSL } from "../../gpu/GpuVsmGeometryAbi.js";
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
  let extent_x = f32(constants.dimensions.w);
  let extent_y = f32(select(constants.dimensions.w, constants.control.z, constants.control.z != 0u));
  return vec4f(texel.x / extent_x * 2.0 - 1.0,
    1.0 - texel.y / extent_y * 2.0, 0.0, 1.0);
}
@fragment fn clear_depth() -> @builtin(frag_depth) f32 { return 0.0; }
`;
/** Clears ONLY static-dirty pages (bit 5 == 0) inside the single physical atlasDepth pool. */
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
  let extent_x = f32(constants.dimensions.w);
  let extent_y = f32(select(constants.dimensions.w, constants.control.z, constants.control.z != 0u));
  return vec4f(texel.x / extent_x * 2.0 - 1.0,
    1.0 - texel.y / extent_y * 2.0, 0.0, 1.0);
}
@fragment fn clear_depth() -> @builtin(frag_depth) f32 { return 0.0; }
`;

/**
 * Card H2 (VSM 2.0): Single-pool static->dynamic SW depth seed compute shader.
 * Reads cached static depth from `atlas_depth` at `record.slot` and initializes `sw_depth[dynamic_layer]`
 * so dynamic WPO triangles can merge via `atomicMax` and flush into the paired `composite_slot` inside
 * the SAME single `atlas_depth` texture (retiring the second full-size `_staticAtlasDepth` texture).
 */
export const VSM_SEED_DYNAMIC_SW_FROM_STATIC_WGSL = /* wgsl */ `
${VSM_PAGE_QUAD_HEADER}
${VSM_RASTER_COMPLETION_WGSL}
@group(0) @binding(2) var atlas_depth: texture_depth_2d;
@group(0) @binding(3) var<storage, read_write> sw_depth: array<u32>;
// x = dynamic layer word offset, y = sw_page_capacity, z = page_texels (64*64), w = pitch (64)
@group(0) @binding(4) var<uniform> seed_params: vec4u;
@group(0) @binding(5) var<storage, read> raster_status: VsmRasterStatus;

@compute @workgroup_size(8, 8, 1)
fn seed_dynamic_sw(@builtin(global_invocation_id) id: vec3u) {
  let record_index = id.z;
  let limit = min(min(allocation.written, constants.control.w), seed_params.y);
  if (record_index >= limit) {
    return;
  }
  // R2.08 sparse dynamic overlay: skip copying static depth for pages with 0 dynamic triangles.
  if (record_index < 1024u &&
      (raster_status.dynamic_page_mask[record_index >> 5u] & (1u << (record_index & 31u))) == 0u) {
    return;
  }
  let pitch = max(1u, seed_params.w);
  if (id.x >= pitch || id.y >= pitch) {
    return;
  }
  let record = allocation.records[record_index];
  if (record.generation != constants.control.x || (record.flags & 2u) == 0u ||
      record.slot >= constants.control.w) {
    return;
  }
  let slots_per_axis = max(1u, constants.dimensions.w / pitch);
  let origin = vec2i(
    i32((record.slot % slots_per_axis) * pitch),
    i32((record.slot / slots_per_axis) * pitch)
  );
  let dims = vec2i(textureDimensions(atlas_depth));
  let coord = clamp(origin + vec2i(i32(id.x), i32(id.y)), vec2i(0), dims - vec2i(1));
  let static_d = textureLoad(atlas_depth, coord, 0);
  let out_idx = seed_params.x + record_index * seed_params.z + id.y * pitch + id.x;
  if (out_idx < arrayLength(&sw_depth)) {
    let cur_dyn = bitcast<f32>(sw_depth[out_idx]);
    sw_depth[out_idx] = bitcast<u32>(max(static_d, cur_dyn));
  }
}
`;

/**
 * Flushes 32-bit atomicMax SW rasterized dirty page depths into the single `depth32float`
 * VSM atlas. Supports both static slots (`flush_params.x == 0`) and paired dynamic
 * `composite_slot`s (`flush_params.x != 0` & `(record.flags >> 16) != 0`).
 */
export const VSM_ATLAS_SW_FLUSH_WGSL = /* wgsl */ `
${VSM_PAGE_QUAD_HEADER}
${VSM_RASTER_COMPLETION_WGSL}
@group(0) @binding(2) var<storage, read> sw_depth: array<u32>;
// x = layer word offset (nonzero => dynamic composite layer), y = sw_page_capacity,
// z = skip dynamic-only (1 = static pass), w = skip overflow pages (1 = greater merge)
@group(0) @binding(3) var<uniform> flush_params: vec4u;
@group(0) @binding(4) var<storage, read> raster_status: VsmRasterStatus;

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
  // Static first-pass ALWAYS still clears overflow pages for HW. Dynamic
  // overflow has no SW seed; ALWAYS must not erase the just-rendered static
  // layer when exact full-unified work targets the original slot.
  if ((flush_params.w != 0u || flush_params.x != 0u) && record_index >= flush_params.y) {
    return output;
  }
  // R2.08 sparse dynamic overlay: skip flushing dynamic composite slots for pages with 0 dynamic triangles.
  if (flush_params.x != 0u && record_index < 1024u &&
      (raster_status.dynamic_page_mask[record_index >> 5u] & (1u << (record_index & 31u))) == 0u) {
    return output;
  }
  let record = allocation.records[record_index];
  if (record.generation != constants.control.x || (record.flags & 2u) == 0u) {
    return output;
  }
  if (flush_params.z != 0u && (record.flags & ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u) != 0u) {
    return output;
  }
  let comp_p1 = record.flags >> 16u;
  let target_slot = select(record.slot, comp_p1 - 1u, flush_params.x != 0u && comp_p1 != 0u);
  if (target_slot >= constants.control.w) {
    return output;
  }
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let slots_per_axis = max(1u, constants.dimensions.w / pitch);
  let origin = vec2f(
    f32((target_slot % slots_per_axis) * pitch),
    f32((target_slot / slots_per_axis) * pitch)
  );
  let local_texel = corners[vertex_index] * f32(pitch);
  let texel = origin + local_texel;
  let extent_x = f32(constants.dimensions.w);
  let extent_y = f32(select(constants.dimensions.w, constants.control.z, constants.control.z != 0u));
  output.position = vec4f(
    texel.x / extent_x * 2.0 - 1.0,
    1.0 - texel.y / extent_y * 2.0,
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
