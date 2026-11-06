import { VSM_MAX_CLIP_LEVELS } from "../gpu/GpuVsmProjectionAbi.js";
import type { VsmQuality } from "../gpu/GpuVsmFilterAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";

/** Filament PCF Low (Castaño 3x3 Gaussian), four hardware comparisons.
 * Reference: f840f1e6aa65ec915f6bc8a2c67869f5ad631e35, Apache-2.0.
 * EEngine adaptation: physical gutter, reverse-Z, per-center plane correction. */
export const VSM_SAMPLING_TYPES_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}

struct VsmSamplingConstants {
  light_view: mat4x4f,
  clip_origin_extent: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  dimensions: vec4u, // virtual pages/axis, page size, border, atlas pages/axis
  control: vec4u,    // clip levels, generation, fixed quality, reserved
  filter_params: vec4f, // angular/depth bias (texels), clip transition ratio, reserved
  depth_range: vec4f, // GPU caster min/max Z, inverse range, validity
  identity: vec4u, // projection epoch, owner namespace, debug view, reserved
  selector: vec4f, // camera world position, distance multiplier
};

const VSM_QUERY_FINE: u32 = 0u;
const VSM_QUERY_COARSE: u32 = 1u;
const VSM_QUERY_MISSING: u32 = 2u;
const VSM_QUERY_STALE: u32 = 3u;
const VSM_QUERY_DIRTY: u32 = 4u;
const VSM_QUERY_OUTSIDE: u32 = 5u;

// Full identities are checked by the post-content-commit producer against the
// current frame. Only these fields have a sampling/debug consumer (16 bytes).
struct VsmSamplingDescriptor {
  slot_x: u32,
  slot_y: u32,
  status: u32,
  reserved: u32,
};

fn vsm_sampling_entries_per_clip(pages: u32) -> u32 {
  let coarse_axis = vsm_storage_axis(pages, 5u);
  return pages * pages + coarse_axis * coarse_axis;
}

fn vsm_sampling_index(level: u32, mip: u32, world: vec2i, pages: u32) -> u32 {
  let axis = vsm_storage_axis(pages, mip);
  let plane = select(0u, pages * pages, mip == 5u);
  return level * vsm_sampling_entries_per_clip(pages) + plane +
    vsm_floor_mod(world.y, axis) * axis + vsm_floor_mod(world.x, axis);
}
`;

export function vsmSamplingWgsl(finalPixel = false, quality?: VsmQuality): string {
  const count = finalPixel ? "final_pixel_vsm_descriptor_count()" : "arrayLength(&vsm_sampling_descriptors)";
  const descriptor = finalPixel ? "final_pixel_vsm_descriptor(index)" : "vsm_sampling_descriptors[index]";
  const source = /* wgsl */ `
${VSM_SAMPLING_TYPES_WGSL}

struct VsmPageQuery {
  entry: VsmPageEntry,
  level: u32,
  status: u32,
  target_status: u32,
};

fn vsm_zero_entry() -> VsmPageEntry {
  return VsmPageEntry(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0, 0, 0u, 0u);
}

fn vsm_clip_level(distance: f32) -> u32 {
  return vsm_select_clip(distance, vsm_constants.clip_origin_extent[0].z,
    vsm_constants.selector.w, vsm_constants.control.x, vsm_constants.dimensions.x);
}

fn vsm_lookup(level: u32, light_xy: vec2f, mip: u32) -> VsmPageQuery {
  let pages = max(1u, vsm_constants.dimensions.x);
  let clip = vsm_constants.clip_origin_extent[level];
  let world = vsm_world_page(light_xy, clip, mip, pages);
  if (!vsm_world_in_window(world, clip, mip, pages)) {
    return VsmPageQuery(vsm_zero_entry(), level, VSM_QUERY_OUTSIDE, VSM_QUERY_OUTSIDE);
  }
  let index = vsm_sampling_index(level, mip, world, pages);
  if (index >= ${count}) {
    return VsmPageQuery(vsm_zero_entry(), level, VSM_QUERY_MISSING, VSM_QUERY_MISSING);
  }
  let descriptor = ${descriptor};
  let entry = VsmPageEntry(descriptor.slot_x, descriptor.slot_y, mip, 0u,
    0u, 0u, 0u, 0u, 0, 0, 0u, 0u);
  let status = descriptor.status;
  return VsmPageQuery(entry, level, status, status);
}

fn vsm_query_selected(light_xy: vec2f, selected: u32) -> VsmPageQuery {
  if (selected == VSM_INVALID_SLOT) {
    return VsmPageQuery(vsm_zero_entry(), 0u, VSM_QUERY_OUTSIDE, VSM_QUERY_OUTSIDE);
  }
  let fine = vsm_lookup(selected, light_xy, 0u);
  if (fine.status == VSM_QUERY_FINE) {
    return fine;
  }
  for (var level = selected + 1u; level < min(VSM_CLIP_LEVELS, vsm_constants.control.x); level++) {
    var adjacent = vsm_lookup(level, light_xy, 0u);
    if (adjacent.status == VSM_QUERY_FINE) {
      adjacent.target_status = fine.status;
      return adjacent;
    }
  }
  for (var level = selected; level < min(${VSM_MAX_CLIP_LEVELS}u, vsm_constants.control.x); level++) {
    var coarse = vsm_lookup(level, light_xy, 5u);
    if (coarse.status == VSM_QUERY_COARSE) {
      coarse.target_status = fine.status;
      return coarse;
    }
  }
  return fine;
}

fn vsm_page_local_uv(light_xy: vec2f, level: u32, mip: u32) -> vec2f {
  let axis = max(1u, vsm_constants.dimensions.x >> mip);
  let page_world = vsm_constants.clip_origin_extent[level].z / f32(axis);
  return fract(light_xy / page_world);
}

fn vsm_receiver_plane_gradient(normal_ws: vec3f, depth_per_texel: f32) -> vec2f {
  let light_normal = (vsm_constants.light_view * vec4f(normal_ws, 0.0)).xyz;
  if (!(abs(light_normal.z) >= 1e-4)) {
    return vec2f(0.0);
  }
  return light_normal.xy / light_normal.z * depth_per_texel;
}

// The complete Gaussian bilinear footprint is within two texels of the
// receiver. Raster writes the whole four-texel gutter, so no per-tap lookup,
// descriptor load, interior clamp, or neighbouring-page residency is needed.
fn vsm_sample_hardware_pcf(query: VsmPageQuery, light_xy: vec2f,
  reference: f32, plane_gradient: vec2f, depth_per_texel: f32) -> f32 {
  let size = vsm_constants.dimensions.y;
  let border = vsm_constants.dimensions.z;
  let stride = size + border * 2u;
  let receiver = vsm_page_local_uv(light_xy, query.level, query.entry.mip) * f32(size);
  let uv = receiver + vec2f(0.5);
  let base = floor(uv) - vec2f(0.5);
  let st = fract(uv);
  let uw = vec2f(3.0 - 2.0 * st.x, 1.0 + 2.0 * st.x);
  let vw = vec2f(3.0 - 2.0 * st.y, 1.0 + 2.0 * st.y);
  let u = vec2f((2.0 - st.x) / uw.x - 1.0, st.x / uw.y + 1.0);
  let v = vec2f((2.0 - st.y) / vw.x - 1.0, st.y / vw.y + 1.0);
  let atlas_base = vec2f(vec2u(query.entry.slot_x, query.entry.slot_y) * stride + vec2u(border));
  let inverse_atlas = vec2f(1.0) / vec2f(textureDimensions(vsm_atlas_depth));
  // One reference per hardware bilinear comparison. Bound the half-texel
  // slope mismatch to prevent acne; no per-component manual comparison.
  // The half-texel approximation must not turn a grazing plane into an
  // arbitrarily large positive visibility bias. Preserve per-center plane
  // correction, but bound its bilinear uncertainty to one shadow texel.
  let slope_error = min(0.5 * dot(abs(plane_gradient), vec2f(1.0)), depth_per_texel);
  var sum = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let x = tap & 1u;
    let y = tap >> 1u;
    let center = base + vec2f(u[x], v[y]);
    // Clear=0 must stay visible even for a negative receiver reference.
    // greater-equal evaluates reference >= stored (reverse-Z visibility).
    let corrected = max(0.0, reference + dot(center - receiver, plane_gradient) + slope_error);
    sum += uw[x] * vw[y] * textureSampleCompareLevel(vsm_atlas_depth,
      vsm_atlas_sampler, (atlas_base + center) * inverse_atlas, corrected);
  }
  return sum * 0.0625;
}

fn vsm_clip_transition_weight(distance: f32, level: u32) -> f32 {
  return vsm_transition_weight(distance, level, vsm_constants.clip_origin_extent[0].z,
    vsm_constants.selector.w, vsm_constants.control.x, vsm_constants.dimensions.x,
    vsm_constants.filter_params.z);
}

fn vsm_sample_query(query: VsmPageQuery, light_xy: vec2f, normal_ws: vec3f,
  reference_depth: f32, angular_bias: f32) -> f32 {
  let extent = vsm_constants.clip_origin_extent[query.level].z;
  let texel_size = extent / f32(vsm_constants.dimensions.x * vsm_constants.dimensions.y) *
    exp2(f32(query.entry.mip));
  let depth_per_texel = texel_size * vsm_constants.depth_range.z;
  let plane_gradient = vsm_receiver_plane_gradient(normal_ws, depth_per_texel);
  let reference = reference_depth + (vsm_constants.filter_params.y + angular_bias) * depth_per_texel;
  return vsm_sample_hardware_pcf(query, light_xy, reference, plane_gradient, depth_per_texel);
}

fn vsm_sample_directional(position_ws: vec3f, normal_ws: vec3f,
  incident: GpuPrimitiveTypeTable, receiver: ${finalPixel ? "vec2u" : "vec2f"}) -> f32 {
  if (vsm_constants.depth_range.w == 0.0) {
    return 1.0;
  }
  let light = (vsm_constants.light_view * vec4f(position_ws, 1.0)).xyz;
  let distance = length(position_ws - vsm_constants.selector.xyz);
  let selected = vsm_clip_level(distance);
  let query = vsm_query_selected(light.xy, selected);
  if (query.status != VSM_QUERY_FINE && query.status != VSM_QUERY_COARSE) {
    return 1.0;
  }
  if (any(light != light) || any(abs(light) > vec3f(3.402823466e38))) {
    return 1.0;
  }
  let receiver_cosine = clamp(dot(normal_ws, incident.direction), 1e-3, 1.0);
  let angular_bias = vsm_constants.filter_params.x * (1.0 - receiver_cosine);
  let reference_depth = (vsm_constants.depth_range.y - light.z) * vsm_constants.depth_range.z;
  var endpoint_query = query;
  var current = 1.0;
  var blend = 0.0;
  // One sampling call site for both fine endpoints; no second filter tree is
  // inlined into every material. The adjacent endpoint is still conditional.
  for (var endpoint = 0u; endpoint < 2u; endpoint++) {
    let filtered = vsm_sample_query(endpoint_query, light.xy, normal_ws,
      reference_depth, angular_bias);
    if (endpoint != 0u) {
      return mix(current, filtered, blend);
    }
    current = filtered;
    if (query.status != VSM_QUERY_FINE || query.level != selected) {
      return current;
    }
    blend = vsm_clip_transition_weight(distance, query.level);
    if (blend <= 0.0) {
      return current;
    }
    endpoint_query = vsm_lookup(query.level + 1u, light.xy, 0u);
    if (endpoint_query.status != VSM_QUERY_FINE) {
      return current;
    }
  }
  return current;
}

fn vsm_debug_color(position_ws: vec3f, receives_shadow: bool, visibility: f32) -> vec3f {
  if (!receives_shadow || vsm_constants.depth_range.w == 0.0) {
    return vec3f(0.0, 0.6, 0.6);
  }
  let light = (vsm_constants.light_view * vec4f(position_ws, 1.0)).xyz;
  let distance = length(position_ws - vsm_constants.selector.xyz);
  let selected = vsm_clip_level(distance);
  let query = vsm_query_selected(light.xy, selected);
  let mode = vsm_constants.identity.z;
  if (mode == 3u) {
    switch query.status {
      case VSM_QUERY_FINE: { return vec3f(0.05, 0.85, 0.15); }
      case VSM_QUERY_COARSE: { return vec3f(0.1, 0.3, 1.0); }
      case VSM_QUERY_MISSING: { return vec3f(1.0, 0.0, 1.0); }
      case VSM_QUERY_STALE: { return vec3f(1.0, 0.05, 0.0); }
      case VSM_QUERY_DIRTY: { return vec3f(1.0, 0.8, 0.0); }
      default: { return vec3f(0.25); }
    }
  }
  if (query.status != VSM_QUERY_FINE && query.status != VSM_QUERY_COARSE) {
    return vec3f(1.0, 0.0, 1.0);
  }
  if (mode == 2u) {
    let hue = f32(query.level) * 0.618033989;
    return clamp(abs(fract(vec3f(hue) + vec3f(0.0, 0.666666667, 0.333333333)) * 6.0 - 3.0) - 1.0,
      vec3f(0.0), vec3f(1.0)) * 0.85 + vec3f(0.05);
  }
  return vec3f(visibility);
}
`;
  if (quality === "fast") {
    const start = source.indexOf("  let uv = receiver + vec2f(0.5);");
    const end = source.indexOf("\nfn vsm_clip_transition_weight", start);
    return source.slice(0, start) + /* wgsl */ `
  let atlas_base = vec2f(vec2u(query.entry.slot_x, query.entry.slot_y) * stride + vec2u(border));
  let inverse_atlas = vec2f(1.0) / vec2f(textureDimensions(vsm_atlas_depth));
  // Use the existing bounded half-texel approximation at the receiver center.
  // Preserve the finite one-texel cap from PCF4, without offset-kernel bias.
  let slope_error = min(0.5 * dot(abs(plane_gradient), vec2f(1.0)), depth_per_texel);
  return textureSampleCompareLevel(vsm_atlas_depth, vsm_atlas_sampler,
    (atlas_base + receiver) * inverse_atlas, max(0.0, reference + slope_error));
}
` + source.slice(end);
  }
  return source;
}

export const VSM_SAMPLING_WGSL = vsmSamplingWgsl();
