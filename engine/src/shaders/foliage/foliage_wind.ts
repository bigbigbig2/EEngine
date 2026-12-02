/**
 * Dual-frame global wind field and shared hierarchical vertex displacement kernel.
 *
 * Dual-frame wind sampling architecture ported from WickedEngine (MIT, commit
 * 0c97cfcdc2a146e12e31ef9464a7aece71706264: shaders/windCS.hlsl &
 * shaders/globals.hlsli::{sample_wind, sample_wind_prev}), adapted to a
 * tileable 256x256 rgba16float world-XZ dual-frame vector field (.rg = current,
 * .ba = previous) with arc-length-preserving trunk bend and twig/leaf flutter.
 */

export const WIND_FIELD_SIZE = 256;
export const WIND_FIELD_FORMAT: GPUTextureFormat = "rgba16float";
/** 256 * 256 * 8 bytes (rgba16float) = 512 KiB per texture; 1.00 MiB for dual ping-pong pair. */
export const WIND_FIELD_TEXTURE_BYTES = WIND_FIELD_SIZE * WIND_FIELD_SIZE * 8;
export const WIND_FIELD_UNIFORM_BYTES = 64;
export const WIND_FIELD_WORKGROUP_SIZE = 8;

export const WIND_FIELD_FLAG_ACTIVE = 1;
export const WIND_FIELD_FLAG_FIRST_ACTIVE = 2;
export const WIND_FIELD_FLAG_CLEAR_TO_REST = 4;

export const WIND_FIELD_UNIFORM_WGSL = /* wgsl */ `
struct WindFieldUniform {
  // xy: normalized XZ direction, z: base speed (m/s), w: gust strength
  direction_speed_gust: vec4f,
  // x: current phase time (s), y: previous phase time (s), z: gust spatial freq (1/m), w: flutter freq (rad/s)
  time_params: vec4f,
  // x: 1 / worldExtent (1/m), y: maxDisplacement clamp (m), z: flags bitmask (as f32 u32-bits), w: generation (u32-bits)
  domain_params: vec4f,
  // x: gust advection speed (m/s), y: trunk bend scale, z: flutter amplitude scale, w: reserved
  flutter_params: vec4f,
}
`;

export const WIND_FIELD_UPDATE_WGSL = /* wgsl */ `
${WIND_FIELD_UNIFORM_WGSL}

// Frame state
@group(0) @binding(0) var<uniform> wind_uniform: WindFieldUniform;
// Previous committed wind field (.rg holds previous frame's current wind)
@group(0) @binding(1) var prev_wind_field: texture_2d<f32>;
// Current frame dual-frame wind field (.rg = curr, .ba = prev)
@group(0) @binding(2) var curr_wind_field: texture_storage_2d<rgba16float, write>;

fn wind_hash22(cell: vec2i, period: i32) -> vec2f {
  let wrapped = ((cell % vec2i(period)) + vec2i(period)) % vec2i(period);
  var p = vec2u(wrapped);
  p = p * vec2u(1664525u, 1013904223u);
  p.x += p.y * 1664525u;
  p.y += p.x * 1013904223u;
  p = p ^ (p >> vec2u(16u));
  p.x += p.y * 1664525u;
  p.y += p.x * 1013904223u;
  p = p ^ (p >> vec2u(16u));
  let angle = f32(p.x & 0x00ffffffu) * (6.28318530718 / 16777216.0);
  return vec2f(cos(angle), sin(angle));
}

fn wind_periodic_gradient_noise(coord: vec2f, period: i32) -> f32 {
  let base = floor(coord);
  let f = coord - base;
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let i0 = vec2i(base);
  let g00 = wind_hash22(i0 + vec2i(0, 0), period);
  let g10 = wind_hash22(i0 + vec2i(1, 0), period);
  let g01 = wind_hash22(i0 + vec2i(0, 1), period);
  let g11 = wind_hash22(i0 + vec2i(1, 1), period);
  let n00 = dot(g00, f - vec2f(0.0, 0.0));
  let n10 = dot(g10, f - vec2f(1.0, 0.0));
  let n01 = dot(g01, f - vec2f(0.0, 1.0));
  let n11 = dot(g11, f - vec2f(1.0, 1.0));
  let nx0 = mix(n00, n10, u.x);
  let nx1 = mix(n01, n11, u.x);
  return mix(nx0, nx1, u.y);
}

// Multi-octave tileable gust wave adapted from WickedEngine windCS.hlsl::compute_wind.
fn wind_compute_vector(uv: vec2f, time: f32) -> vec2f {
  let dir = wind_uniform.direction_speed_gust.xy;
  let speed = wind_uniform.direction_speed_gust.z;
  let gust = wind_uniform.direction_speed_gust.w;
  let inv_extent = wind_uniform.domain_params.x;
  let gust_speed = wind_uniform.flutter_params.x;
  let advect_uv = dir * (time * gust_speed * inv_extent);
  let p = fract(uv - advect_uv);

  // 6-octave periodic gradient turbulence (periods 32, 16, 8, 4, 2, 1 across tile)
  // matching WickedEngine's 6-octave /1../32 cascade with exact wrap continuity.
  var wave_offset = 0.0;
  wave_offset += wind_periodic_gradient_noise(p * 32.0, 32) * 0.25;
  wave_offset += wind_periodic_gradient_noise(p * 16.0, 16) * 0.50;
  wave_offset += wind_periodic_gradient_noise(p * 8.0, 8) * 0.75;
  wave_offset += wind_periodic_gradient_noise(p * 4.0, 4) * 1.00;
  wave_offset += wind_periodic_gradient_noise(p * 2.0, 2) * 1.00;
  wave_offset += wind_periodic_gradient_noise(p * 1.0, 1) * 0.50;

  let freq_scale = max(wind_uniform.time_params.z * 16.0, 0.1);
  let phase = fma(time, max(speed * 0.45, 0.25), wave_offset * freq_scale);
  let primary_wave = sin(phase);
  let lateral_wave = cos(phase * 0.73 + wave_offset * 1.37);

  let steady = speed * 0.35;
  let gust_surge = (0.5 + 0.5 * primary_wave) * gust * max(speed * 0.5, 1.0);
  let lateral_dir = vec2f(-dir.y, dir.x);
  let lateral_mag = lateral_wave * gust * 0.25 * max(speed * 0.35, 0.5);
  return dir * (steady + gust_surge) + lateral_dir * lateral_mag;
}

@compute @workgroup_size(${WIND_FIELD_WORKGROUP_SIZE}, ${WIND_FIELD_WORKGROUP_SIZE})
fn wind_field_update(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(curr_wind_field);
  if (id.x >= dims.x || id.y >= dims.y) {
    return;
  }
  let flags = bitcast<u32>(wind_uniform.domain_params.z);
  let prev_rg = textureLoad(prev_wind_field, vec2i(id.xy), 0).rg;

  if ((flags & ${WIND_FIELD_FLAG_CLEAR_TO_REST}u) != 0u) {
    textureStore(curr_wind_field, vec2i(id.xy), vec4f(0.0, 0.0, prev_rg.x, prev_rg.y));
    return;
  }
  if ((flags & ${WIND_FIELD_FLAG_ACTIVE}u) == 0u) {
    textureStore(curr_wind_field, vec2i(id.xy), vec4f(0.0));
    return;
  }

  let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(dims);
  let curr_rg = wind_compute_vector(uv, wind_uniform.time_params.x);
  let out_prev = select(prev_rg, curr_rg, (flags & ${WIND_FIELD_FLAG_FIRST_ACTIVE}u) != 0u);
  textureStore(curr_wind_field, vec2i(id.xy), vec4f(curr_rg.x, curr_rg.y, out_prev.x, out_prev.y));
}
`;

export function foliageWindConsumerLayoutEntries(
  uniformBinding: number,
  textureBinding: number,
  samplerBinding: number,
  visibility: GPUShaderStageFlags
): GPUBindGroupLayoutEntry[] {
  return [
    {
      binding: uniformBinding,
      visibility,
      buffer: {
        type: "uniform",
        minBindingSize: WIND_FIELD_UNIFORM_BYTES
      }
    },
    {
      binding: textureBinding,
      visibility,
      texture: {
        sampleType: "float",
        viewDimension: "2d"
      }
    },
    {
      binding: samplerBinding,
      visibility,
      sampler: {
        type: "filtering"
      }
    }
  ];
}

/**
 * Shared WGSL consumer bindings and deterministic hierarchical vertex
 * displacement kernel. Identical math is used across PackedVisibility,
 * OpaqueDirectionalLight, GiScreenProbes, and NativeSurface (curr + prev).
 */
export function foliageWindConsumerWgsl(
  group: number,
  uniformBinding: number,
  textureBinding: number,
  samplerBinding: number
): string {
  return /* wgsl */ `
${WIND_FIELD_UNIFORM_WGSL}

// Global dual-frame wind field
@group(${group}) @binding(${uniformBinding}) var<uniform> foliage_wind_uniform: WindFieldUniform;
@group(${group}) @binding(${textureBinding}) var foliage_wind_field: texture_2d<f32>;
@group(${group}) @binding(${samplerBinding}) var foliage_wind_sampler: sampler;

fn foliage_wind_is_active() -> bool {
  return (bitcast<u32>(foliage_wind_uniform.domain_params.z) & (${WIND_FIELD_FLAG_ACTIVE}u | ${WIND_FIELD_FLAG_CLEAR_TO_REST}u)) != 0u;
}

fn foliage_wind_sample_2d(world_xz: vec2f, use_prev: bool) -> vec2f {
  if (!foliage_wind_is_active()) {
    return vec2f(0.0);
  }
  let sample_uv = world_xz * foliage_wind_uniform.domain_params.x;
  let wind_sample = textureSampleLevel(foliage_wind_field, foliage_wind_sampler, sample_uv, 0.0);
  return select(wind_sample.rg, wind_sample.ba, use_prev);
}

fn foliage_wind_phase_time(use_prev: bool) -> f32 {
  return select(foliage_wind_uniform.time_params.x, foliage_wind_uniform.time_params.y, use_prev);
}

fn foliage_wind_displace(
  local_pos: vec3f,
  local_normal: vec3f,
  world_rest: vec3f,
  pivot_world: vec3f,
  bounds_min: vec3f,
  bounds_max: vec3f,
  has_vertex_color: bool,
  vertex_color: vec4f,
  wind_params_bits: u32,
  use_prev: bool
) -> vec3f {
  if (!foliage_wind_is_active()) {
    return vec3f(0.0);
  }
  let wind_params = unpack2x16float(wind_params_bits);
  let wind_strength = abs(wind_params.x);
  let wind_flutter = abs(wind_params.y);
  let use_vertex_color_weights = has_vertex_color && ((wind_params_bits & 0x8000u) != 0u);
  if (wind_strength <= 0.0 && wind_flutter <= 0.0) {
    return vec3f(0.0);
  }

  var trunk_weight = 0.0;
  var flutter_weight = 0.0;
  var branch_phase = 0.0;
  if (use_vertex_color_weights) {
    trunk_weight = saturate(vertex_color.r);
    flutter_weight = saturate(vertex_color.g);
    branch_phase = vertex_color.b * 6.28318530718;
  } else {
    // Assets without authored vertex colors (format.mask & 32 == 0) derive
    // height-squared trunk weight so the root at y == bounds_min.y stays pinned.
    let height_span = max(bounds_max.y - bounds_min.y, 1e-4);
    let height_norm = saturate((local_pos.y - bounds_min.y) / height_span);
    trunk_weight = height_norm * height_norm;
    let center_xz = (bounds_min.xz + bounds_max.xz) * 0.5;
    let radius_xz = max(length((bounds_max.xz - bounds_min.xz) * 0.5), 1e-4);
    let radial = saturate(length(local_pos.xz - center_xz) / radius_xz);
    flutter_weight = height_norm * height_norm * radial;
    // Coherent per-instance phase (no rapid per-vertex wrap that would crumple
    // continuous trunks/branches); authored vertex_color.b still gives per-branch phase.
    branch_phase = dot(pivot_world, vec3f(0.37, 0.19, 0.53));
  }

  if (trunk_weight <= 0.0 && flutter_weight <= 0.0) {
    return vec3f(0.0);
  }

  let inv_extent = foliage_wind_uniform.domain_params.x;
  let sample_uv = pivot_world.xz * inv_extent;
  let wind_sample = textureSampleLevel(foliage_wind_field, foliage_wind_sampler, sample_uv, 0.0);
  let wind_xz = select(wind_sample.rg, wind_sample.ba, use_prev);
  let wind_mag = length(wind_xz);
  if (wind_mag <= 1e-6) {
    return vec3f(0.0);
  }

  // Tier 1: rigid arc-length-preserving cantilever bend (UE Pivot Painter
  // RotateAboutAxis equivalent) in the vertical (wind_dir, Y) plane.
  // Rotates every horizontal cross-section rigidly by theta = atan2(bend, h),
  // preserving trunk/canopy width and volume with zero cross-section squashing.
  let offset = world_rest - pivot_world;
  let bend_xz = wind_xz * (wind_strength * foliage_wind_uniform.flutter_params.y * trunk_weight);
  let bend_len2 = dot(bend_xz, bend_xz);
  var displacement = vec3f(0.0);
  if (bend_len2 > 1e-12 && offset.y > 1e-4) {
    let bend_len = sqrt(bend_len2);
    let bend_dir = bend_xz / bend_len;
    let h = offset.y;
    let inv_hyp = inverseSqrt(h * h + bend_len2);
    let cos_t = h * inv_hyp;
    let sin_t = bend_len * inv_hyp;
    let along = dot(offset.xz, bend_dir);
    let new_along = along * cos_t + h * sin_t;
    let new_y = -along * sin_t + h * cos_t;
    let delta_xz = bend_dir * (new_along - along);
    displacement = vec3f(delta_xz.x, new_y - h, delta_xz.y);
  }

  // Tier 2 & 3: secondary crosswind branch sway and high-frequency leaf flutter.
  // Purely position-continuous (no split-normal dependence) so UV seams and
  // hard-normal branches stay 100% watertight under strong wind flutter.
  if (wind_flutter > 0.0 && flutter_weight > 0.0) {
    let time = select(foliage_wind_uniform.time_params.x, foliage_wind_uniform.time_params.y, use_prev);
    let phase = time * foliage_wind_uniform.time_params.w + branch_phase +
      dot(local_pos, vec3f(0.35, 0.25, 0.35));
    let wind_dir = wind_xz / wind_mag;
    let side = vec3f(-wind_dir.y, 0.0, wind_dir.x);
    let flutter_amp = wind_mag * wind_flutter * foliage_wind_uniform.flutter_params.z * flutter_weight;
    let branch_sway = side * (sin(phase * 0.5) * flutter_amp);
    let leaf_flutter = (vec3f(0.0, 1.0, 0.0) * cos(phase) +
      vec3f(wind_dir.x, 0.0, wind_dir.y) * sin(phase * 1.37)) * (flutter_amp * 0.5);
    displacement += branch_sway + leaf_flutter;
  }

  let max_disp = max(foliage_wind_uniform.domain_params.y, 0.0);
  if (max_disp > 0.0) {
    let disp_len2 = dot(displacement, displacement);
    if (disp_len2 > max_disp * max_disp) {
      displacement *= max_disp * inverseSqrt(disp_len2);
    }
  } else {
    return vec3f(0.0);
  }
  return displacement;
}
`;
}
