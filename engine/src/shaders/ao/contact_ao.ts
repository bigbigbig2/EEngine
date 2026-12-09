/**
 * Single-Pass Half-Resolution Horizon Contact AO with Fused 3x3 LDS Bilateral Denoise.
 *
 * Faithfully ports the horizon-integral & Algorithm 2 bent-normal equations from
 * Intel XeGTAO (`GameTechDev/XeGTAO` `a5b1686c7ea37788eeb3576b5be47f7c03db532c`, MIT;
 * `XeGTAO.hlsli::XeGTAO_MainPass`, `vaGTAO.hlsl::SpatioTemporalNoise`) into a single
 * `@workgroup_size(16, 16)` compute pass writing a `14x14` interior tile after a 1-texel
 * halo LDS 3x3 depth+normal bilateral filter.
 *
 * Reads:
 *   - Shared `UnifiedDepthPyramid` (`rg32float`, `.x = minReverseZ`, `.y = maxReverseZ`)
 *   - `raw_depth` (`depth32float`)
 *   - `deferred_gbuf` Layer 0 (real normal-mapped `mapped_normal` via `deferred_surface_read.ts`;
 *     falls back to 4-tap depth-reconstructed normal only on non-deferred pixels)
 *   - `hilbert_lut` (64x64 R16U Hilbert curve spatial-temporal rotation)
 *
 * Output:
 *   - Scalar modes (`performance`, `fast`): half-res `r16float` (`0.99 MiB` @ 1080p, 100% Core)
 *   - Directional modes (`directional` half-res, `reference` full-res): `r32uint` packed bent normal + visibility
 *   - Zero private depth mip chain, zero `work_guide` buffer, zero 80 B/px temporal AO history.
 */
import { AO_PROFILES, type AmbientOcclusionMode } from "../../render/ao/AmbientOcclusionSettings.js";
import { XE_GTAO_DIRECTIONAL_WGSL } from "../../render/ao/XeGtaoDirectionalAbi.js";
import { XE_GTAO_PREP_BYTES } from "../../render/ao/XeGtaoPreparationAbi.js";
import { DEFERRED_SURFACE_READ_NORMAL_WGSL } from "../deferred_surface_read.js";
import { XE_GTAO_NORMAL_MATH_WGSL } from "../xegtao/xegtao_preparation.js";

export const CONTACT_AO_UNIFORM_BYTES = XE_GTAO_PREP_BYTES + 64; // 96 + 4*vec4 = 160 B
export const CONTACT_AO_WG_SIZE = 16;
// V2-W2 (W2-E): Full 16x16 active tile with clamped 3x3 LDS bilateral (eliminates 30.6% wasted halo raymarching).
export const CONTACT_AO_TILE_INTERIOR = 16;

export function contactAoOutputExtent(
  width: number,
  height: number,
  mode: AmbientOcclusionMode
): readonly [number, number] {
  const rate = AO_PROFILES[mode].rate;
  if (rate === 1) {
    return [width, height];
  }
  return [Math.max(1, width >>> 1), Math.max(1, height >>> 1)];
}

export function contactAoWgsl(mode: AmbientOcclusionMode): string {
  const { rate, slices, steps, filters, directional, format } = AO_PROFILES[mode];
  const doBilateral = filters > 0;
  return /* wgsl */ `
struct XeGtaoPrep {
  viewport: vec4f,       // width, height, 1/width, 1/height
  depth_unpack: vec4f,   // projection[10], projection[14], tanHalfFovX, tanHalfFovY
  ndc_to_view: vec4f,    // mul.xy, add.xy (includes jitter)
  effect: vec4f,         // world-unit radius, falloff, radius multiplier, noise index
  main: vec4f,           // sample distribution, thin compensation, final power, mip offset
  output_control: vec4f, // x=strength, y=far world-unit radius (0=off), z=far fade start, w=far fade end
};

struct ContactAoUniforms {
  xe: XeGtaoPrep,
  view_col0: vec4f,      // column 0 of camera viewMatrix (xyz)
  view_col1: vec4f,      // column 1 of camera viewMatrix (xyz)
  view_col2: vec4f,      // column 2 of camera viewMatrix (xyz)
  extra: vec4u,          // x=out_width, y=out_height, z=frame_index, w=has_gbuf
};

@group(0) @binding(0) var<uniform> params: ContactAoUniforms;
@group(0) @binding(1) var raw_depth: texture_depth_2d;
@group(0) @binding(2) var depth_pyramid: texture_2d<f32>;
@group(0) @binding(3) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(4) var hilbert_lut: texture_2d<u32>;
@group(0) @binding(5) var out_ao: texture_storage_2d<${format}, write>;

fn xe_view_depth(device_depth: f32) -> f32 {
  return min(3.402823466e+38, params.xe.depth_unpack.y /
    max(device_depth + params.xe.depth_unpack.x, 1.0e-30));
}

fn xe_view_position(uv: vec2f, depth: f32) -> vec3f {
  return vec3f((params.xe.ndc_to_view.xy * uv + params.xe.ndc_to_view.zw) * depth, depth);
}

${XE_GTAO_NORMAL_MATH_WGSL}
${XE_GTAO_DIRECTIONAL_WGSL}
${DEFERRED_SURFACE_READ_NORMAL_WGSL}

const XE_PI: f32 = 3.141592653589793;
const XE_HALF_PI: f32 = 1.5707963267948966;
const XE_SLICES: u32 = ${slices}u;
const XE_STEPS: u32 = ${steps}u;

fn xe_fast_sqrt(value: f32) -> f32 {
  return bitcast<f32>(0x1fbd1df5u + (bitcast<u32>(value) >> 1u));
}

fn xe_fast_acos(value: f32) -> f32 {
  let x = abs(clamp(value, -1.0, 1.0));
  let estimate = (-0.156583 * x + 1.570796) * xe_fast_sqrt(1.0 - x);
  return select(3.141593 - estimate, estimate, value >= 0.0);
}

fn xe_noise(pixel: vec2u) -> vec2f {
  let index = textureLoad(hilbert_lut, vec2i(pixel & vec2u(63u)), 0).x +
    288u * (u32(params.xe.effect.w) % 64u);
  return fract(vec2f(0.5) + f32(index) *
    vec2f(0.7548776662466928, 0.5698402909980533));
}

fn xe_raw_depth(pixel: vec2i) -> f32 {
  let hi = vec2i(params.xe.viewport.xy) - vec2i(1);
  return textureLoad(raw_depth, clamp(pixel, vec2i(0), hi), 0);
}

fn xe_source_depth(pixel: vec2i) -> f32 {
  return xe_view_depth(xe_raw_depth(pixel));
}

fn contact_ao_sample_position(
  uv: vec2f,
  mip: u32,
  max_level: u32,
  base_pyr_dims: vec2u,
  full_dims: vec2u,
  center_z: f32,
  radius: f32
) -> vec3f {
  let clamped_uv = clamp(uv, vec2f(0.0), vec2f(0.999999));
  // Near-field offsets (mip == 0, <= 4.5 px): sample exact full-res depth32float at texel center.
  // Beyond 4.5 px (> 2.25 half-res texels), affine planar d_mid on half-res depth_pyramid stays
  // self-occlusion-free with 4x better L2 locality.
  if (mip == 0u) {
    let px = clamp(vec2i(floor(clamped_uv * vec2f(full_dims))), vec2i(0), vec2i(full_dims) - vec2i(1));
    let exact_uv = (vec2f(px) + vec2f(0.5)) * params.xe.viewport.zw;
    let raw_d = textureLoad(raw_depth, px, 0);
    return xe_view_position(exact_uv, xe_view_depth(raw_d));
  }
  // Farther offsets: depth_pyramid mip 0 is already half-res (2x2 full px), so shift mip by -1.
  let pyr_mip = min(mip - 1u, max_level);
  let mip_dims = max(vec2u(1u), base_pyr_dims >> vec2u(pyr_mip));
  let coord = clamp(vec2i(floor(clamped_uv * vec2f(mip_dims))), vec2i(0), vec2i(mip_dims) - vec2i(1));
  let cell_uv = (vec2f(coord) + vec2f(0.5)) / vec2f(mip_dims);
  let min_max = textureLoad(depth_pyramid, coord, i32(pyr_mip)).xy;
  let d_near = xe_view_depth(min_max.y);
  let d_far = xe_view_depth(min_max.x);
  // In Reverse-Z perspective projection, reverse-Z is an exact affine function of screen (u, v) on
  // every planar surface: 0.5*(minRZ + maxRZ) is the exact depth at the mip cell center (zero grazing
  // self-occlusion and zero mip-block striping). Preserve near/far bounds across real depth jumps.
  let d_mid = xe_view_depth(0.5 * (min_max.x + min_max.y));
  let sky_straddle = min_max.x <= 1.0e-6;
  let foreground_outlier = (center_z - d_near) > radius && !sky_straddle && abs(center_z - d_far) < radius;
  let near_occluder_edge = (d_far - center_z) > radius && abs(center_z - d_near) < radius;
  let sample_z = select(
    select(select(d_mid, d_near, near_occluder_edge), d_far, foreground_outlier),
    d_near,
    sky_straddle
  );
  return xe_view_position(cell_uv, sample_z);
}

fn contact_ao_world_to_xe_normal(world_n: vec3f) -> vec3f {
  let rot = mat3x3f(params.view_col0.xyz, params.view_col1.xyz, params.view_col2.xyz);
  let cam_n = rot * world_n;
  let xe_n = vec3f(cam_n.x, cam_n.y, -cam_n.z);
  let len2 = dot(xe_n, xe_n);
  return select(vec3f(0.0, 0.0, -1.0), xe_n * inverseSqrt(max(len2, 1.0e-20)), len2 > 1.0e-20);
}

fn contact_ao_unpack_lds_normal(bits: u32) -> vec3f {
  let v = vec3f(
    f32(bits & 2047u) / 2047.0,
    f32((bits >> 11u) & 2047u) / 2047.0,
    f32(bits >> 22u) / 1023.0
  ) * 2.0 - 1.0;
  let len2 = dot(v, v);
  return select(vec3f(0.0, 0.0, -1.0), v * inverseSqrt(max(len2, 1.0e-20)), len2 > 1.0e-20);
}

${
  directional
    ? /* wgsl */ `
fn xe_rotate_bent(local: vec3f, view: vec3f) -> vec3f {
  let e = -view.z;
  if (abs(e) > 1.0 - 0.0003) {
    return local;
  }
  let v = cross(vec3f(0.0, 0.0, -1.0), view);
  let h = 1.0 / (1.0 + e);
  return e * local + h * v * dot(v, local) + cross(v, local);
}
`
    : ""
}

${
  doBilateral
    ? directional
      ? /* wgsl */ `
var<workgroup> wg_ao_bent: array<vec4f, 256>;
var<workgroup> wg_z: array<f32, 256>;
var<workgroup> wg_norm: array<u32, 256>;
`
      : /* wgsl */ `
var<workgroup> wg_ao_z: array<vec2f, 256>;
var<workgroup> wg_norm: array<u32, 256>;
`
    : ""
}

@compute @workgroup_size(${CONTACT_AO_WG_SIZE}, ${CONTACT_AO_WG_SIZE})
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u
) {
  let out_dims = params.extra.xy;
  let full_dims = vec2u(params.xe.viewport.xy);
  let raw_coord = vec2i(group_id.xy * ${CONTACT_AO_WG_SIZE}u + local_id.xy);
  let coord = clamp(raw_coord, vec2i(0), vec2i(out_dims) - vec2i(1));
  let ucoord = vec2u(coord);

  // Representative full-res pixel for this output cell (stable top-left for rate=2, fallback to valid 2x2 neighbor).
  let first = ucoord * ${rate}u;
  var pixel = min(first, full_dims - vec2u(1u));
  var selected_depth = xe_raw_depth(vec2i(pixel));
  ${
    rate > 1
      ? `if (selected_depth <= 0.0) {
    for (var oy = 0u; oy < ${rate}u; oy++) {
      for (var ox = 0u; ox < ${rate}u; ox++) {
        let cand = first + vec2u(ox, oy);
        if (all(cand < full_dims)) {
          let d = xe_raw_depth(vec2i(cand));
          if (selected_depth <= 0.0 && d > 0.0) {
            pixel = cand;
            selected_depth = d;
          }
        }
      }
    }
  }`
      : ""
  }

  var vis_raw = 1.0;
  var view_z_store = 0.0;
  var normal = vec3f(0.0, 0.0, -1.0);
  ${directional ? "var bent_raw = vec3f(0.0, 0.0, -1.0);" : ""}

  if (selected_depth > 0.0) {
    let at = vec2i(pixel);
    let center_depth = xe_view_depth(selected_depth);
    view_z_store = center_depth;
    let uv = (vec2f(pixel) + vec2f(0.5)) * params.xe.viewport.zw;

    // Prefer real normal-mapped G-Buffer normal (eliminates 5-tap depth-normal creasing);
    // fall back to Intel XeGTAO edge-preserving 4-tap depth normal on non-deferred pixels.
    var got_gbuf_normal = false;
    if (params.extra.w != 0u) {
      let gbuf_sample = deferred_read_mapped_normal(deferred_rt2, at, params.extra.z);
      if (gbuf_sample.valid) {
        normal = contact_ao_world_to_xe_normal(gbuf_sample.mapped_normal);
        got_gbuf_normal = true;
      }
    }
    if (!got_gbuf_normal) {
      let left_depth = xe_source_depth(at + vec2i(-1, 0));
      let right_depth = xe_source_depth(at + vec2i(1, 0));
      let top_depth = xe_source_depth(at + vec2i(0, -1));
      let bottom_depth = xe_source_depth(at + vec2i(0, 1));
      let edges = xe_edges(center_depth, left_depth, right_depth, top_depth, bottom_depth);
      normal = xe_normal(
        xe_view_position(uv, center_depth),
        xe_view_position(uv - vec2f(params.xe.viewport.z, 0.0), left_depth),
        xe_view_position(uv + vec2f(params.xe.viewport.z, 0.0), right_depth),
        xe_view_position(uv - vec2f(0.0, params.xe.viewport.w), top_depth),
        xe_view_position(uv + vec2f(0.0, params.xe.viewport.w), bottom_depth),
        edges
      );
    }

    let view_z = center_depth * 0.9999;
    let center = xe_view_position(uv, view_z);
    let view_vec = normalize(-center);
    // Ensure mapped normal faces the camera hemisphere so horizon projection never flips.
    if (dot(normal, view_vec) < 0.0) {
      normal = -normal;
    }

    var effect_radius = params.xe.effect.x;
    if (params.xe.output_control.y > effect_radius) {
      let far_t = smoothstep(params.xe.output_control.z, params.xe.output_control.w, view_z);
      effect_radius = mix(effect_radius, params.xe.output_control.y, far_t);
    }
    let radius = effect_radius * params.xe.effect.z;
    let falloff_frac = params.xe.effect.y * 0.80;
    let falloff_range = falloff_frac * radius;
    let falloff_from = radius * (1.0 - falloff_frac);
    let falloff_mul = -1.0 / falloff_range;
    let falloff_add = falloff_from / falloff_range + 1.0;
    let pixel_size_at_z = view_z * params.xe.ndc_to_view.x * params.xe.viewport.z;
    let screen_radius = radius / max(pixel_size_at_z, 1.0e-20);
    let min_s = 1.5 / max(screen_radius, 1.0e-5);
    let noise = xe_noise(ucoord);
    let max_pyr_level = max(textureNumLevels(depth_pyramid), 1u) - 1u;
    let base_pyr_dims = textureDimensions(depth_pyramid, 0);
    var visibility = 0.0;
    var flat_visibility = 0.0;
    ${directional ? "var bent_accum = vec3f(0.0);" : ""}

    for (var slice = 0u; slice < XE_SLICES; slice++) {
      let phi = (f32(slice) + noise.x) / f32(XE_SLICES) * XE_PI;
      let direction = vec3f(cos(phi), sin(phi), 0.0);
      let omega = vec2f(direction.x, -direction.y) * screen_radius;
      let ortho = direction - dot(direction, view_vec) * view_vec;
      let axis = normalize(cross(ortho, view_vec));
      let projected = normal - axis * dot(normal, axis);
      let sign_norm = sign(dot(ortho, projected));
      var projected_length = length(projected);
      let cos_norm = clamp(dot(projected, view_vec) / max(projected_length, 1.0e-20), 0.0, 1.0);
      let n = sign_norm * xe_fast_acos(cos_norm);
      let low0 = cos(n + XE_HALF_PI);
      let low1 = cos(n - XE_HALF_PI);
      var horizon0 = low0;
      var horizon1 = low1;

      for (var step = 0u; step < XE_STEPS; step++) {
        let step_base = f32(slice + step * XE_STEPS) * 0.6180339887498948;
        let step_noise = fract(noise.y + step_base);
        let distribution = (f32(step) + step_noise) / f32(XE_STEPS);
        let s = distribution * distribution + min_s;
        let offset_px = s * omega;
        let offset_len = length(offset_px);
        let mip_level = clamp(log2(max(offset_len, 1.0e-20)) - params.xe.main.w, 1.0, 5.0);
        let mip = select(min(4u, u32(floor(mip_level + 0.5))), 0u, offset_len <= 4.5);
        let offset_uv = round(offset_px) * params.xe.viewport.zw;
        let uv0 = uv + offset_uv;
        let uv1 = uv - offset_uv;
        // Skip off-screen clamped horizon samples so steep walls at viewport borders never darken.
        // Preserve 100% physical occlusion inside 0..0.55*radius (contact corners & thinwall);
        // only accelerate falloff for detached foreground blockers floating far ahead of walls.
        if (all(uv0 >= vec2f(0.0)) && all(uv0 <= vec2f(1.0))) {
          let sample0 = contact_ao_sample_position(uv0, mip, max_pyr_level, base_pyr_dims, full_dims, view_z, radius);
          let delta0 = sample0 - center;
          let distance0 = max(length(delta0), 1.0e-20);
          let horizon_vec0 = delta0 / distance0;
          let fg_excess0 = max(-delta0.z - 0.55 * radius, 0.0);
          let falloff_dist0 = distance0 + fg_excess0 * 0.75;
          let weight0 = clamp(falloff_dist0 * falloff_mul + falloff_add, 0.0, 1.0);
          let sample_cos0 = mix(low0, dot(horizon_vec0, view_vec), weight0);
          horizon0 = max(horizon0, sample_cos0);
        }
        if (all(uv1 >= vec2f(0.0)) && all(uv1 <= vec2f(1.0))) {
          let sample1 = contact_ao_sample_position(uv1, mip, max_pyr_level, base_pyr_dims, full_dims, view_z, radius);
          let delta1 = sample1 - center;
          let distance1 = max(length(delta1), 1.0e-20);
          let horizon_vec1 = delta1 / distance1;
          let fg_excess1 = max(-delta1.z - 0.55 * radius, 0.0);
          let falloff_dist1 = distance1 + fg_excess1 * 0.75;
          let weight1 = clamp(falloff_dist1 * falloff_mul + falloff_add, 0.0, 1.0);
          let sample_cos1 = mix(low1, dot(horizon_vec1, view_vec), weight1);
          horizon1 = max(horizon1, sample_cos1);
        }
      }

      projected_length = mix(projected_length, 1.0, 0.05);
      let h0 = -xe_fast_acos(horizon1);
      let h1 = xe_fast_acos(horizon0);
      let arc0 = (cos_norm + 2.0 * h0 * sin(n) - cos(2.0 * h0 - n)) * 0.25;
      let arc1 = (cos_norm + 2.0 * h1 * sin(n) - cos(2.0 * h1 - n)) * 0.25;
      let flat_arc = max(cos_norm + n * sin(n), 1.0e-4);
      visibility += projected_length * (arc0 + arc1);
      flat_visibility += projected_length * flat_arc;
      ${
        directional
          ? /* wgsl */ `
      let t0 = (6.0 * sin(h0 - n) - sin(3.0 * h0 - n) +
        6.0 * sin(h1 - n) - sin(3.0 * h1 - n) + 16.0 * sin(n) -
        3.0 * (sin(h0 + n) + sin(h1 + n))) / 12.0;
      let t1 = (-cos(3.0 * h0 - n) - cos(3.0 * h1 - n) + 8.0 * cos(n) -
        3.0 * (cos(h0 + n) + cos(h1 + n))) / 12.0;
      bent_accum += xe_rotate_bent(vec3f(direction.xy * t0, -t1), view_vec) * projected_length;
`
          : ""
      }
    }

    // Ratio-normalized visibility removes discrete slice-angle quadrature variance on grazing flat walls
    // while preserving exact cosine-weighted horizon occlusion inside crevices and 90-degree corners.
    vis_raw = clamp(visibility / max(flat_visibility, 1.0e-5), 0.0, 1.0);
    ${
      directional
        ? `let bent_len2 = dot(bent_accum, bent_accum);
    bent_raw = select(normal, bent_accum * inverseSqrt(max(bent_len2, 1.0e-20)), bent_len2 > 1.0e-12);`
        : ""
    }
  }

  ${
    doBilateral
      ? /* wgsl */ `
  let lidx = local_id.y * ${CONTACT_AO_WG_SIZE}u + local_id.x;
  wg_norm[lidx] = xe_pack_normal(normal);
  ${
    directional
      ? `wg_ao_bent[lidx] = vec4f(bent_raw, vis_raw);
  wg_z[lidx] = view_z_store;`
      : `wg_ao_z[lidx] = vec2f(vis_raw, view_z_store);`
  }
  workgroupBarrier();

  // Full 16x16 active tile performs plane- and normal-aware 13-tap 5x5 diamond LDS bilateral
  // denoise (0 VRAM reads, 0 exp() SFU ops, hoisted view-ray deltas): smooths Hilbert blue-noise
  // cleanly on grazing flat walls while keeping 90-degree crevices and convex edges razor-sharp.
  if (any(raw_coord < vec2i(0)) || any(raw_coord >= vec2i(out_dims))) {
    return;
  }

  var final_vis = vis_raw;
  ${directional ? "var final_bent = bent_raw;" : ""}
  if (view_z_store > 0.0) {
    let center_uv = (vec2f(pixel) + vec2f(0.5)) * params.xe.viewport.zw;
    let center_ray = params.xe.ndc_to_view.xy * center_uv + params.xe.ndc_to_view.zw;
    let step_ray = params.xe.ndc_to_view.xy * (f32(${rate}u) * params.xe.viewport.zw);
    let center_pos = vec3f(center_ray * view_z_store, view_z_store);
    let inv_plane_tol = 1.0 / max(0.010 * params.xe.effect.x, view_z_store * 0.006);
    let inv_z_scale = 12.0 / max(view_z_store, 0.05);
    var wsum = 0.0;
    ${directional ? "var sum_val = vec4f(0.0);" : "var sum_vis = 0.0;"}
    for (var dy = -2; dy <= 2; dy++) {
      let sy = i32(local_id.y) + dy;
      if (sy < 0 || sy >= ${CONTACT_AO_WG_SIZE}) {
        continue;
      }
      let ny = u32(sy);
      let max_dx = 2 - abs(dy);
      for (var dx = -max_dx; dx <= max_dx; dx++) {
        let sx = i32(local_id.x) + dx;
        if (sx < 0 || sx >= ${CONTACT_AO_WG_SIZE}) {
          continue;
        }
        let nx = u32(sx);
        let sidx = ny * ${CONTACT_AO_WG_SIZE}u + nx;
        ${
          directional
            ? `let sz = wg_z[sidx];
        let sval = wg_ao_bent[sidx];`
            : `let saz = wg_ao_z[sidx];
        let sz = saz.y;`
        }
        if (sz <= 0.0) {
          continue;
        }
        let sn = contact_ao_unpack_lds_normal(wg_norm[sidx]);
        let nd = max(dot(normal, sn), 0.0);
        if (nd < 0.78) {
          continue;
        }
        let n_ray = center_ray + vec2f(f32(dx), f32(dy)) * step_ray;
        let n_pos = vec3f(n_ray * sz, sz);
        let plane_err = max(abs(dot(n_pos - center_pos, normal)), abs(dot(center_pos - n_pos, sn)));
        let rel_plane = plane_err * inv_plane_tol;
        let pw = 1.0 / (1.0 + rel_plane * rel_plane);
        let rel_d = abs(sz - view_z_store) * inv_z_scale;
        let dw = 1.0 / (1.0 + rel_d * rel_d);
        let sw = 1.0 / (1.0 + 0.35 * f32(dx * dx + dy * dy));
        let nd2 = nd * nd;
        let nd4 = nd2 * nd2;
        let nd8 = nd4 * nd4;
        let nw = nd8 * nd8;
        let w = sw * pw * dw * nw;
        ${directional ? "sum_val += sval * w;" : "sum_vis += saz.x * w;"}
        wsum += w;
      }
    }
    if (wsum > 1.0e-6) {
      ${
        directional
          ? `let avg = sum_val / wsum;
      final_vis = avg.w;
      let bl2 = dot(avg.xyz, avg.xyz);
      final_bent = select(normal, avg.xyz * inverseSqrt(max(bl2, 1.0e-20)), bl2 > 1.0e-12);`
          : `final_vis = sum_vis / wsum;`
      }
    }
  }
  final_vis = max(0.03, pow(clamp(final_vis, 0.0, 1.0), params.xe.main.z));
  final_vis = clamp(1.0 - params.xe.output_control.x * (1.0 - final_vis), 0.0, 1.0);
  if (view_z_store <= 0.0) {
    final_vis = 1.0;
    ${directional ? "final_bent = vec3f(0.0, 0.0, -1.0);" : ""}
  }
  textureStore(out_ao, raw_coord, ${
    directional
      ? "vec4u(xe_encode_directional(final_vis, final_bent), bitcast<u32>(selected_depth), 0u, 0u)"
      : "vec4f(final_vis, selected_depth, 0.0, 1.0)"
  });
`
      : /* wgsl */ `
  if (any(raw_coord < vec2i(0)) || any(raw_coord >= vec2i(out_dims))) {
    return;
  }
  var final_vis = vis_raw;
  if (view_z_store > 0.0) {
    final_vis = max(0.03, pow(clamp(final_vis, 0.0, 1.0), params.xe.main.z));
    final_vis = clamp(1.0 - params.xe.output_control.x * (1.0 - final_vis), 0.0, 1.0);
  } else {
    final_vis = 1.0;
  }
  textureStore(out_ao, raw_coord, ${
    directional
      ? "vec4u(xe_encode_directional(final_vis, bent_raw), bitcast<u32>(selected_depth), 0u, 0u)"
      : "vec4f(final_vis, selected_depth, 0.0, 1.0)"
  });
`
  }
}
`;
}
