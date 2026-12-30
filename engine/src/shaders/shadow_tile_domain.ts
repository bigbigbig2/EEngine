import { VSM_MAX_CLIP_LEVELS, VSM_SHADOW_DOMAIN_HEADER_BYTES } from "../gpu/GpuVsmProjectionAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm/vsm_page_table.js";
import { VSM_PAGE_WORK_WGSL } from "../gpu/GpuVsmAdmissionAbi.js";
import { VSM_WPO_WEIGHT_WGSL } from "./vsm/vsm_foliage_wpo.js";

// Fine 64^2 -> 1^2 pyramid (172 words), coarse 4^2 -> 1^2 (one word).
// Each clip starts on a 16B boundary. Pyramid 0 = ALL selected dirty pages,
// Pyramid 1 (at SHADOW_TILE_STATIC_WORD_OFFSET) = STATIC-DIRTY pages only.
export const SHADOW_TILE_WORDS_PER_CLIP = 176;
export const SHADOW_TILE_STATIC_WORD_OFFSET = VSM_MAX_CLIP_LEVELS * SHADOW_TILE_WORDS_PER_CLIP;
export const SHADOW_TILE_DOMAIN_BYTES =
  VSM_SHADOW_DOMAIN_HEADER_BYTES + SHADOW_TILE_STATIC_WORD_OFFSET * 2 * 4;
const MATH = /* wgsl */ `
// Closed-form sum_{l=0}^{mip-1} (64 >> l)^2 = (4^7 - 1)/3 * (1 - 4^-mip) = 5461 - (5461 >> 2*mip) for mip < 7.
fn shadow_pyramid_offset(mip: u32) -> u32 {
  return select(5461u, 5461u - (5461u >> (mip * 2u)), mip < 7u);
}
fn shadow_pyramid_bit(world: vec2i, mip: u32) -> u32 {
  let axis = 64u >> mip;
  return shadow_pyramid_offset(mip) + (u32(world.y) & (axis - 1u)) * axis + (u32(world.x) & (axis - 1u));
}
`;
export const SHADOW_TILE_QUERY_WGSL = /* wgsl */ `
${VSM_WPO_WEIGHT_WGSL}
struct ShadowTileDomain {
  light_view: mat4x4f,
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  control: vec4u,
  wpo_origin_dist: vec4f,
  wpo_control: vec4f,
  // x: alphaTestedShadowMaxDistance (0 = unlimited), y: alphaTestedLodErrorScale (>= 1.0)
  foliage_policy: vec4f,
  padding: array<vec4u, ${(VSM_SHADOW_DOMAIN_HEADER_BYTES - 64 - VSM_MAX_CLIP_LEVELS * 16 - 64) / 16}>,
  rows: array<vec4u, ${(SHADOW_TILE_STATIC_WORD_OFFSET * 2) / 4}>,
}
@group(2) @binding(15) var<uniform> shadow_tiles: ShadowTileDomain;
fn shadow_tile_row(word: u32) -> u32 {
  return shadow_tiles.rows[word >> 2u][word & 3u];
}
${MATH}
fn shadow_wpo_weight(pivot_world: vec3f, instance_flags: u32) -> f32 {
  return vsm_wpo_weight(
    pivot_world,
    instance_flags,
    shadow_tiles.wpo_origin_dist,
    shadow_tiles.wpo_control.z,
    shadow_tiles.wpo_control.y
  );
}
fn shadow_alpha_tested_max_dist() -> f32 {
  return max(shadow_tiles.foliage_policy.x, 0.0);
}
fn shadow_alpha_tested_lod_scale() -> f32 {
  return max(shadow_tiles.foliage_policy.y, 1.0);
}
fn shadow_domain_separate_static_dynamic() -> bool {
  return shadow_tiles.wpo_control.x != 0.0;
}
fn shadow_domain_layer_offset(static_only: bool) -> u32 {
  return select(0u, ${SHADOW_TILE_STATIC_WORD_OFFSET}u, static_only && shadow_domain_separate_static_dynamic());
}
fn shadow_domain_clip_count() -> u32 {
  return select(${VSM_MAX_CLIP_LEVELS}u, min(shadow_tiles.control.x, ${VSM_MAX_CLIP_LEVELS}u), shadow_tiles.control.x != 0u);
}
fn shadow_domain_hit_layer(light: vec2f, radius: vec2f, level: u32, coarse: bool, layer_offset: u32) -> bool {
  if any(light != light) || any(radius != radius) || any(radius < vec2f(0.0)) { return true; }
  let clip_base = layer_offset + level * ${SHADOW_TILE_WORDS_PER_CLIP}u;
  let root_word = clip_base + select(170u, 172u, coarse);
  if ((shadow_tile_row(root_word) & (1u << 20u)) == 0u) { return false; }
  let cell = shadow_tiles.clips[level].z / select(64.0, 2.0, coarse);
  let rounding = (abs(light) + radius + vec2f(1.0)) * 0.000004;
  let padded_radius = radius + vec2f(cell * (4.0 / 64.0)) + rounding;
  let domain_axis = select(64.0, 4.0, coarse);
  if max(padded_radius.x, padded_radius.y) * 2.0 >= cell * domain_axis {
    return true;
  }
  let diameter = max(padded_radius.x, padded_radius.y) * 2.0 / cell;
  let mip = u32(clamp(ceil(log2(max(diameter, 1.0))), 0.0, select(6.0, 2.0, coarse)));
  let size = cell * exp2(f32(mip));
  let lo_float = floor((light - padded_radius) / size);
  let hi_float = floor((light + padded_radius) / size);
  if any(abs(lo_float) > vec2f(1e9)) || any(abs(hi_float) > vec2f(1e9)) { return true; }
  let lo = vec2i(lo_float);
  let hi = vec2i(hi_float);
  let axis = select(64u, 4u, coarse) >> mip;
  let mask = axis - 1u;
  let base_bit = select(
    shadow_pyramid_offset(mip),
    select(select(20u, 16u, mip == 1u), 0u, mip == 0u),
    coarse
  );
  for (var y = lo.y; y <= hi.y; y++) {
    let row_bit = base_bit + (u32(y) & mask) * axis;
    for (var x = lo.x; x <= hi.x; x++) {
      let bit = row_bit + (u32(x) & mask);
      let word = clip_base + select(bit >> 5u, 172u, coarse);
      if (shadow_tile_row(word) & (1u << (bit & 31u))) != 0u { return true; }
    }
  }
  return false;
}
fn shadow_domain_hit(light: vec2f, radius: vec2f, level: u32, coarse: bool) -> bool {
  return shadow_domain_hit_layer(light, radius, level, coarse, 0u);
}
fn hierarchy_shadow_texel_layer(sphere: EEngineWorldSphere, static_only: bool) -> f32 {
  let layer_offset = shadow_domain_layer_offset(static_only);
  let light = (shadow_tiles.light_view * vec4f(sphere.center, 1.0)).xy;
  let radius = sphere.radius * vec2f(
    length(vec3f(shadow_tiles.light_view[0].x, shadow_tiles.light_view[1].x, shadow_tiles.light_view[2].x)),
    length(vec3f(shadow_tiles.light_view[0].y, shadow_tiles.light_view[1].y, shadow_tiles.light_view[2].y)));
  var finest = 3.402823466e38;
  let clip_count = shadow_domain_clip_count();
  for (var level = 0u; level < clip_count; level++) {
    let clip = shadow_tiles.clips[level];
    if clip.z <= 0.0 || clip.w >= finest { continue; }
    if shadow_domain_hit_layer(light, radius, level, false, layer_offset) {
      finest = clip.w;
    }
  }
  for (var level = 0u; level < clip_count; level++) {
    let clip = shadow_tiles.clips[level];
    let coarse_texel = clip.w * 32.0;
    if clip.z <= 0.0 || coarse_texel >= finest { continue; }
    if shadow_domain_hit_layer(light, radius, level, true, layer_offset) {
      finest = coarse_texel;
    }
  }
  return finest;
}
fn hierarchy_shadow_texel(sphere: EEngineWorldSphere) -> f32 {
  return hierarchy_shadow_texel_layer(sphere, false);
}
fn hierarchy_shadow_requested_layer(sphere: EEngineWorldSphere, static_only: bool) -> bool {
  return hierarchy_shadow_texel_layer(sphere, static_only) < 3.402823466e38;
}
fn hierarchy_shadow_requested(sphere: EEngineWorldSphere) -> bool {
  return hierarchy_shadow_texel_layer(sphere, false) < 3.402823466e38;
}
fn hierarchy_shadow_selected(sphere: EEngineWorldSphere) -> bool {
  return hierarchy_shadow_requested(sphere);
}
fn shadow_domain_any_selected() -> bool {
  let clip_count = shadow_domain_clip_count();
  for (var level = 0u; level < clip_count; level++) {
    if shadow_tiles.clips[level].z <= 0.0 { continue; }
    let base = level * ${SHADOW_TILE_WORDS_PER_CLIP}u;
    if ((shadow_tile_row(base + 170u) | shadow_tile_row(base + 172u)) & (1u << 20u)) != 0u {
      return true;
    }
  }
  return false;
}
fn hierarchy_shadow_aabb_requested_layer(world_min: vec3f, world_max: vec3f, static_only: bool) -> bool {
  let layer_offset = shadow_domain_layer_offset(static_only);
  let center = (world_min + world_max) * 0.5;
  let extent = (world_max - world_min) * 0.5;
  let light = (shadow_tiles.light_view * vec4f(center, 1.0)).xy;
  let radius =
    abs(shadow_tiles.light_view[0].xy) * extent.x +
    abs(shadow_tiles.light_view[1].xy) * extent.y +
    abs(shadow_tiles.light_view[2].xy) * extent.z;
  let slot_count = shadow_domain_clip_count() * 2u;
  for (var slot = 0u; slot < slot_count; slot++) {
    let level = slot >> 1u;
    if shadow_tiles.clips[level].z <= 0.0 { continue; }
    if shadow_domain_hit_layer(light, radius, level, (slot & 1u) != 0u, layer_offset) {
      return true;
    }
  }
  return false;
}
fn hierarchy_shadow_aabb_requested(world_min: vec3f, world_max: vec3f) -> bool {
  return hierarchy_shadow_aabb_requested_layer(world_min, world_max, false);
}
// Coarse guard pages (mip 5) of the coarsest active clip: the lowest
// resolution any selected page can raster at.
fn hierarchy_shadow_coarsest_texel() -> f32 {
  var coarsest = 0.0;
  let clip_count = shadow_domain_clip_count();
  for (var level = 0u; level < clip_count; level++) {
    let clip = shadow_tiles.clips[level];
    if clip.z > 0.0 { coarsest = max(coarsest, clip.w * 32.0); }
  }
  return coarsest;
}
// Error in texels of the finest selected page the bounds intersect. Bounds
// outside every selected page fall back to the coarsest page texel, never to
// a zero error that would freeze an arbitrarily coarse cut.
fn hierarchy_shadow_error(world_error: f32, sphere: EEngineWorldSphere) -> f32 {
  var texel = hierarchy_shadow_texel(sphere);
  if texel >= 3.402823466e38 { texel = hierarchy_shadow_coarsest_texel(); }
  return world_error / max(texel, 1e-20);
}
`;

export const SHADOW_TILE_BUILD_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
${VSM_WPO_WEIGHT_WGSL}
${MATH}
struct Constants { light_view: mat4x4f, clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>, control: vec4u, }
${VSM_PAGE_WORK_WGSL}
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(2) var<storage, read> allocation: VsmAllocation;
@group(0) @binding(3) var<storage, read_write> rows: array<atomic<u32>>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= allocation.written { return; }
  let page = allocation.records[id.x];
  let is_static_dirty = (page.flags & VSM_PAGE_DYNAMIC_ONLY) == 0u;
  let coordinate = vsm_page_entry_coordinates(page.virtual_page, constants.control.y);
  let coarse = coordinate.y == 5u;
  // Query expands caster bounds by the actual gutter; do not mark entire
  // neighbour pages and spuriously refine their full interiors at fine LOD.
  for (var mip = 0u; mip <= select(6u, 2u, coarse); mip++) {
    let parent = vec2i(floor(vec2f(page.world) / exp2(f32(mip))));
    var bit = shadow_pyramid_bit(parent, mip);
    if coarse {
      let axis = 4u >> mip;
      bit = select(select(20u, 16u, mip == 1u), 0u, mip == 0u) +
        (u32(parent.y) & (axis - 1u)) * axis + (u32(parent.x) & (axis - 1u));
    }
    let word = coordinate.x * ${SHADOW_TILE_WORDS_PER_CLIP}u + select(bit / 32u, 172u, coarse);
    let mask = 1u << (bit & 31u);
    atomicOr(&rows[word], mask);
    if (is_static_dirty) {
      atomicOr(&rows[${SHADOW_TILE_STATIC_WORD_OFFSET}u + word], mask);
    }
  }
}
`;
