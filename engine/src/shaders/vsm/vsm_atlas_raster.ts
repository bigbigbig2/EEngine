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
