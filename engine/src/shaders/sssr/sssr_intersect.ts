import { FOG_TYPES_AND_SAMPLING_WGSL } from "../fog.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../atmosphere/runtime.js";
import {
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT,
} from "../deferred_surface_read.js";
import {
  SSSR_INDIRECT_LAYOUT_WGSL,
  SSSR_MIRROR_ITEM_WGSL,
} from "../../render/reflections/SssrAbi.js";
import { SSSR_COLOR_WGSL, SSSR_FRAME_WGSL, SSSR_MATH_WGSL, SSSR_VNDF_WGSL } from "./sssr_common.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "../gi/gi_world_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../gi/gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "../gi/gi_world_environment.js";

export { SSSR_VNDF_WGSL };

/**
 * Pass Scope 1A-Classify (`Refl/Classify`): Ultra-lean ~18-VGPR Work-Prepare + Checkerboard Ray Compaction.
 * Reads Split Unified MRT (`RT1/RT2/RT3`) + `UnifiedDepthPyramid` (with O(1) sky skip & flat coplanar 1-read
 * fast path), writes compact 16 B `work_surface_out`, records `active_tiles_out`, and packs ONLY active
 * traced pixels into `trace_queue_out` so `Refl/Intersect` runs at 100% full warp efficiency with 0 MRT prep code.
 */
export function reflClassifyWgsl(requireTier1Directive = false): string {
  const tier1 = requireTier1Directive ? "requires texture_formats_tier1;\n" : "";
  return /* wgsl */ `${tier1}
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var gbuf_rt3: texture_2d<u32>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(6) var work_identity: texture_2d<u32>;
@group(0) @binding(7) var<storage, read> current_exposure: array<f32>;

@group(1) @binding(0) var<storage, read_write> work_surface_out: array<SssrWorkSurface>;
@group(1) @binding(1) var<storage, read_write> active_tiles_out: array<u32>;
@group(1) @binding(2) var<storage, read_write> trace_queue_out: array<u32>;
@group(1) @binding(3) var<storage, read_write> counts: array<atomic<u32>>;
@group(1) @binding(4) var raw_out: texture_storage_2d<rgba16float, write>;
@group(1) @binding(5) var ray_length_out: texture_storage_2d<r16float, write>;
@group(1) @binding(6) var history_rad_clear: texture_storage_2d<rgba16float, write>;
@group(1) @binding(7) var history_stat_clear: texture_storage_2d<rgba16float, write>;
@group(1) @binding(8) var<storage, read_write> debug_values: array<f32>;

var<workgroup> wg_tile_active: atomic<u32>;
var<workgroup> wg_ray_count: atomic<u32>;
var<workgroup> wg_ray_base: u32;
var<workgroup> wg_rays: array<u32, 64>;

struct SssrCandidate {
  normal: vec3f,
  alpha: f32,
  z: f32,
  lobe: u32,
  motion_valid: bool,
  eligible: bool,
}

fn sssr_read_mrt_candidate(pixel: vec2u) -> SssrCandidate {
  var c: SssrCandidate;
  let max_alpha = frame.settings.x;
  let allow_coat = frame.physical.y > 0.5;
  var base_alpha = 1.0;
  // Fastest possible matte early-reject when clearcoat SSSR is off: a single 4 B rgba8unorm
  // load from gbuf_rt1 rejects ~99% of matte pixels on Sponza without touching depth/rt2/identity.
  if (!allow_coat) {
    let base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
    base_alpha = base_r * base_r;
    if (!(base_alpha < max_alpha)) {
      return c;
    }
  }
  let z = textureLoad(final_depth, vec2i(pixel), 0);
  if (!(z > 0.0 && z <= 1.0)) {
    return c;
  }
  let rt2 = textureLoad(gbuf_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, frame.dimensions.w)) {
    return c;
  }
  let has_coat_flag = allow_coat && (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
  if (allow_coat && !has_coat_flag) {
    let base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
    base_alpha = base_r * base_r;
    if (!(base_alpha < max_alpha)) {
      return c;
    }
  }
  let id = textureLoad(work_identity, vec2i(pixel), 0).x;
  if (id >= 0xfffffffdu) {
    return c;
  }
  let motion_valid = (rt2.y & 8u) != 0u;
  if (has_coat_flag && all(pixel < textureDimensions(gbuf_rt3))) {
    let rt3 = textureLoad(gbuf_rt3, vec2i(pixel), 0);
    let ext_w = unpack4x8unorm(rt3.w);
    if (ext_w.x > 0.02) {
      let coat_r = deferred_decode_roughness(ext_w.y);
      let coat_alpha = coat_r * coat_r;
      if (coat_alpha < max_alpha) {
        let has_trans = (rt2.y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
        c.normal = deferred_unpack_coat_normal(rt3.y, has_trans);
        c.alpha = coat_alpha;
        c.lobe = 1u;
        c.motion_valid = motion_valid;
        c.eligible = true;
        c.z = z;
        return c;
      }
    }
    let base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
    base_alpha = base_r * base_r;
  }
  if (base_alpha < max_alpha) {
    c.normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    c.alpha = base_alpha;
    c.lobe = 0u;
    c.motion_valid = motion_valid;
    c.eligible = true;
    c.z = z;
  }
  return c;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane == 0u) {
    atomicStore(&wg_tile_active, 0u);
    atomicStore(&wg_ray_count, 0u);
    wg_ray_base = 0u;
  }
  workgroupBarrier();

  let work_xy = group.xy * 8u + local_id.xy;
  let in_bounds = all(work_xy < frame.work.xy);
  let checkerboard = (frame.work.w & 2u) != 0u;
  let scale = frame.work.z;

  if (in_bounds) {
    let base_px = work_xy * scale;
    var chosen_pixel = min(base_px, frame.dimensions.xy - vec2u(1u));
    var chosen: SssrCandidate;

    let want_trace_slot = !checkerboard || (((work_xy.x ^ work_xy.y ^ frame.state.x) & 1u) == 0u);
    var skip_sky = false;
    var flat_block = scale == 1u || !want_trace_slot;
    if (scale == 2u) {
      let hzb_dims = textureDimensions(depth_hierarchy, 0);
      if (all(work_xy < hzb_dims)) {
        let hzb = textureLoad(depth_hierarchy, vec2i(work_xy), 0).xy;
        if (!(hzb.y > 0.0)) {
          skip_sky = true;
        } else if (hzb.x > 0.0 && (hzb.y - hzb.x) <= hzb.y * 0.015) {
          flat_block = true;
        }
      }
    }

    if (!skip_sky) {
      if (flat_block) {
        chosen = sssr_read_mrt_candidate(chosen_pixel);
      } else {
        var best_z = -1.0;
        var best_alpha = 1e9;
        for (var oy = 0u; oy < 2u; oy++) {
          for (var ox = 0u; ox < 2u; ox++) {
            let px = base_px + vec2u(ox, oy);
            if (all(px < frame.dimensions.xy)) {
              let c = sssr_read_mrt_candidate(px);
              if (c.eligible && (c.z > best_z + 1e-5 || (abs(c.z - best_z) <= 1e-5 && c.alpha < best_alpha))) {
                best_z = c.z;
                best_alpha = c.alpha;
                chosen = c;
                chosen_pixel = px;
              }
            }
          }
        }
      }
    }

    let work_idx = sssr_work_index(work_xy);
    let traced = chosen.eligible && want_trace_slot;
    let force_clear = (frame.work.w & 4u) != 0u;
    let curr_tag = (frame.work.w >> 8u) & 0xfffu;
    if (chosen.eligible) {
      let packed_n = pack2x16snorm(deferred_oct_encode(chosen.normal));
      let packed_m = sssr_pack_work_meta_tagged(chosen.alpha, chosen.lobe, chosen.motion_valid, true, traced, curr_tag);
      work_surface_out[work_idx] = SssrWorkSurface(
        chosen_pixel.y * frame.dimensions.x + chosen_pixel.x,
        chosen.z,
        packed_n,
        packed_m
      );
      atomicOr(&wg_tile_active, 1u);
      if (traced) {
        let local_slot = atomicAdd(&wg_ray_count, 1u);
        wg_rays[local_slot] = (work_xy.x & 0xffffu) | ((work_xy.y & 0xffffu) << 16u);
      } else {
        textureStore(raw_out, vec2i(work_xy), vec4f(0.0));
        textureStore(ray_length_out, vec2i(work_xy), vec4f(-1.0, 0.0, 0.0, 0.0));
      }
    } else if (force_clear) {
      // Zero-write skip for ineligible matte/sky pixels: 12-bit frame tag in packed_meta[20..31]
      // invalidates stale slots without writing a single byte on inactive pixels during normal frames.
      work_surface_out[work_idx].packed_meta = 0u;
      textureStore(raw_out, vec2i(work_xy), vec4f(0.0));
      textureStore(ray_length_out, vec2i(work_xy), vec4f(-1.0, 0.0, 0.0, 0.0));
      textureStore(history_rad_clear, vec2i(work_xy), vec4f(0.0));
      textureStore(history_stat_clear, vec2i(work_xy), vec4f(0.0));
      if (frame.state.w == 3u) {
        debug_values[work_idx] = 1.0;
      }
    }
  }

  workgroupBarrier();

  let ray_cnt = atomicLoad(&wg_ray_count);
  if (lane == 0u) {
    if (atomicLoad(&wg_tile_active) != 0u) {
      let tile_slot = atomicAdd(&counts[0], 1u);
      if (tile_slot < arrayLength(&active_tiles_out)) {
        active_tiles_out[tile_slot] = (group.x & 0xffffu) | ((group.y & 0xffffu) << 16u);
      }
    }
    if (ray_cnt > 0u) {
      wg_ray_base = atomicAdd(&counts[2], ray_cnt);
    }
  }
  workgroupBarrier();

  if (lane < ray_cnt) {
    let dst = wg_ray_base + lane;
    if (dst < arrayLength(&trace_queue_out)) {
      trace_queue_out[dst] = wg_rays[lane];
    }
  }
}
`;
}

/**
 * Pass Scope 1B-Intersect (`Refl/Intersect`): Compacted 100%-Active-Warp Indirect HiZ Raymarch +
 * 4-Mip `prev_lit_hdr` Reprojection + 1-Tap Aerial/Froxel LUT + Inline GI `octFiltered` + Mirror SDF Queue.
 * Zero MRT prep, zero sky/matte/untraced lanes!
 */
export function reflTraceHizWgsl(
  air = false,
  fog = false,
  requireTier1Directive = false
): string {
  const tier1 = requireTier1Directive ? "requires texture_formats_tier1;\n" : "";
  return /* wgsl */ `${tier1}
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_MIRROR_ITEM_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${SSSR_VNDF_WGSL}
${air ? ATMOSPHERE_RUNTIME_WGSL : ""}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL : ""}

struct ReflGiProbeGeom {
  positionDepth: vec4f,
  normalValid: vec4f,
}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var gbuf_rt3: texture_2d<u32>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(6) var work_identity: texture_2d<u32>;
@group(0) @binding(7) var<storage, read> current_exposure: array<f32>;

@group(1) @binding(0) var<storage, read> work_surface_in: array<SssrWorkSurface>;
@group(1) @binding(1) var<storage, read> trace_queue_in: array<u32>;
@group(1) @binding(2) var<storage, read_write> mirror_queue_out: array<SssrMirrorItem>;
@group(1) @binding(3) var<storage, read_write> counts: array<atomic<u32>>;
@group(1) @binding(4) var<storage, read> noise_tables: array<u32>;
@group(1) @binding(5) var prev_lit_hdr: texture_2d<f32>;
@group(1) @binding(6) var prev_lit_depth: texture_2d<f32>;
@group(1) @binding(7) var raw_out: texture_storage_2d<rgba16float, write>;
@group(1) @binding(8) var ray_length_out: texture_storage_2d<r16float, write>;
@group(1) @binding(9) var<uniform> work_args: SssrIndirectWork;
@group(1) @binding(10) var<storage, read_write> debug_values: array<f32>;

@group(2) @binding(0) var gi_oct_filtered: texture_2d<f32>;
@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;
@group(2) @binding(2) var linear_sampler: sampler;
${
  air
    ? `
@group(2) @binding(3) var<uniform> atmosphere: PhysicalEnvironmentParameters;
@group(2) @binding(4) var air_transmittance: texture_2d<f32>;
@group(2) @binding(5) var air_aerial_lut: texture_3d<f32>;
@group(2) @binding(6) var air_sampler: sampler;
`
    : ""
}
${
  fog && air
    ? `
@group(2) @binding(7) var<uniform> fog_params: FogParameters;
@group(2) @binding(8) var fog_froxel_lut: texture_3d<f32>;
`
    : ""
}

struct SssrHit {
  position: vec3f,
  valid: u32,
  endpoint_valid: u32,
}

// AMD MIT: prepare_blue_noise_texture.h::SampleRandomNumber/Vector2D (inline, 0 texture pass).
fn sssr_blue_noise(pixel: vec2u, phase: u32) -> vec2f {
  let p = pixel & vec2u(127u);
  let index = (p.x + p.y * 128u) * 8u;
  let rotation = f32(phase & 255u) * 1.61803398875;
  let a = (f32(noise_tables[0] ^ noise_tables[65536u + index]) + 0.5) * (1.0 / 256.0);
  let b = (f32(noise_tables[1] ^ noise_tables[65537u + index]) + 0.5) * (1.0 / 256.0);
  return fract(vec2f(a, b) + rotation);
}

fn sssr_depth_extent(mip: i32) -> vec2u {
  return max(vec2u(1u), frame.dimensions.xy >> vec2u(u32(mip)));
}

fn sssr_depth_at_mip(pixel: vec2i, mip: i32) -> f32 {
  if (mip == 0) {
    return textureLoad(final_depth, pixel, 0);
  }
  return textureLoad(depth_hierarchy, pixel, mip - 1).y;
}

// AMD MIT: ffx_sssr_intersect.h::FFX_SSSR_HierarchicalRaymarch (48-step mirrors, 28-step mip-1 rough).
fn sssr_march(origin: vec3f, direction: vec3f, alpha: f32) -> SssrHit {
  var position = origin;
  if (!sssr_finite3(direction) || all(direction.xy == vec2f(0.0))) {
    return SssrHit(position, 0u, 0u);
  }
  let floor_offset = select(vec2f(1.0), vec2f(0.0), direction.xy < vec2f(0.0));
  let uv_offset = 0.005 / vec2f(frame.dimensions.xy) *
    select(vec2f(1.0), vec2f(-1.0), direction.xy < vec2f(0.0));
  var dimensions = vec2f(frame.dimensions.xy);
  let initial_plane = (floor(origin.xy * dimensions) + floor_offset) / dimensions + uv_offset;
  var initial_t = vec2f(3.402823466e38);
  if (direction.x != 0.0) {
    initial_t.x = (initial_plane.x - origin.x) / direction.x;
  }
  if (direction.y != 0.0) {
    initial_t.y = (initial_plane.y - origin.y) / direction.y;
  }
  var distance = min(initial_t.x, initial_t.y);
  position = origin + distance * direction;
  // Keep mip=0 start for smooth/mirror surfaces (r < 0.15) so puddles never self-intersect mip 1;
  // rough rays (r >= 0.15) safely start at mip 1 with tighter step caps on full-rate.
  let is_rough = alpha >= 0.0225;
  var mip = select(0, 1, is_rough && frame.dimensions.z >= 1u);
  let max_steps = select(frame.capacity.z, min(frame.capacity.z, select(28u, 20u, frame.work.z == 1u)), is_rough);
  for (var iteration = 0u; iteration < max_steps; iteration++) {
    if (!sssr_finite3(position) || !sssr_inside(position.xy) || position.z < 0.0 || position.z > 1.0) {
      return SssrHit(position, 0u, select(0u, 1u, sssr_finite3(position)));
    }
    dimensions = vec2f(sssr_depth_extent(mip));
    let cell = position.xy * dimensions;
    let surface_z = sssr_depth_at_mip(vec2i(cell), mip);
    let xy_plane = (floor(cell) + floor_offset) / dimensions + uv_offset;
    var intersections = vec3f(3.402823466e38);
    if (direction.x != 0.0) {
      intersections.x = (xy_plane.x - origin.x) / direction.x;
    }
    if (direction.y != 0.0) {
      intersections.y = (xy_plane.y - origin.y) / direction.y;
    }
    if (direction.z < 0.0) {
      intersections.z = (surface_z - origin.z) / direction.z;
    }
    let nearest = min(min(intersections.x, intersections.y), intersections.z);
    let above_surface = surface_z < position.z;
    let skipped_tile = bitcast<u32>(nearest) != bitcast<u32>(intersections.z) && above_surface;
    if (above_surface) {
      distance = nearest;
    }
    position = origin + distance * direction;
    if (skipped_tile) {
      mip = min(mip + 1, i32(frame.dimensions.z));
    } else {
      if (mip == 0) {
        return SssrHit(position, 1u, 1u);
      }
      mip--;
    }
  }
  return SssrHit(position, 0u, select(0u, 1u, sssr_finite3(position)));
}

// Validate HiZ hit directly against Split MRT RT2 (accepts unlit Pass 1 emitters where z > 0 & RT2 invalid).
fn sssr_validate(hit: SssrHit, origin_uv: vec2f, world_direction: vec3f) -> f32 {
  if (hit.valid == 0u || !sssr_finite3(hit.position) || !sssr_inside(hit.position.xy) || hit.position.z < 0.0 || hit.position.z > 1.0) {
    return 0.0;
  }
  let delta = abs(hit.position.xy - origin_uv);
  if (all(delta < 2.0 / vec2f(frame.dimensions.xy))) {
    return 0.0;
  }
  let pixel = vec2i(sssr_clamp(vec2i(hit.position.xy * vec2f(frame.dimensions.xy))));
  let z = textureLoad(final_depth, pixel, 0);
  if (!(z > 0.0 && z <= 1.0)) {
    return 0.0;
  }
  let rt2 = textureLoad(gbuf_rt2, pixel, 0).xy;
  if (deferred_is_valid_pixel(rt2.y, frame.dimensions.w)) {
    let hit_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    if (dot(hit_normal, world_direction) > 0.0) {
      return 0.0;
    }
  }
  let surface = sssr_unproject(vec3f(hit.position.xy, z), frame.inv_projection);
  let ray_hit = sssr_unproject(hit.position, frame.inv_projection);
  let error_distance = length(surface - ray_hit);
  let fov = 0.05 * vec2f(f32(frame.dimensions.y) / f32(frame.dimensions.x), 1.0);
  let border = smoothstep(vec2f(0.0), fov, hit.position.xy) *
    (1.0 - smoothstep(vec2f(1.0) - fov, vec2f(1.0), hit.position.xy));
  let eff_thickness = max(frame.settings.y, abs(ray_hit.z) * 0.025);
  let confidence = 1.0 - smoothstep(0.0, eff_thickness, error_distance);
  return border.x * border.y * confidence * confidence;
}

fn sssr_endpoint_length(hit: SssrHit, view_origin: vec3f) -> f32 {
  if (hit.endpoint_valid == 0u || !sssr_finite3(hit.position)) {
    return -1.0;
  }
  let world_endpoint = frame.inv_view_projection * vec4f(
    hit.position.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit.position.z, 1.0);
  if (!sssr_finite3(world_endpoint.xyz) || !(abs(world_endpoint.w) > 0.0) ||
      !(abs(world_endpoint.w) <= 3.402823466e38)) {
    return -1.0;
  }
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let distance = length(world_endpoint.xyz / world_endpoint.w - world_origin);
  if (!(distance >= 0.0) || !(distance <= 3.402823466e38)) {
    return -1.0;
  }
  return min(distance, 65000.0);
}

fn refl_gi_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

fn refl_gi_hemi_oct_encode(v: vec3f) -> vec2f {
  let vz = max(v.z, 0.0);
  let p = v.xy / max(abs(v.x) + abs(v.y) + vz, 1e-7);
  return vec2f(p.x + p.y, p.x - p.y);
}

// Inline GI octFiltered lookup for reflection misses: deterministic 2x2 coplanar bilinear probe
// gather (eliminates single-probe jitter crawl and grazing-floor probe rejection holes).
fn refl_sample_gi_oct(
  full_pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  surface_normal: vec3f,
  reflection_dir: vec3f
) -> vec4f {
  let probe_dims = (frame.dimensions.xy + vec2u(15u)) / 16u;
  let oct_dims = textureDimensions(gi_oct_filtered, 0);
  let probe_count = probe_dims.x * probe_dims.y;
  if (
    oct_dims.x <= 1u ||
    probe_dims.x == 0u ||
    probe_dims.y == 0u ||
    oct_dims.x < probe_dims.x * 4u ||
    arrayLength(&gi_probe_geom) < probe_count
  ) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let oct_size_f = f32(oct_dims.x / probe_dims.x);
  let p_grid = (vec2f(full_pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let p0 = vec2i(floor(p_grid));
  let pf = clamp(p_grid - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let max_probe = vec2i(probe_dims) - vec2i(1);
  let plane_tol = max(0.18, view_depth * 0.04);

  var rad_acc = vec3f(0.0);
  var sky_acc = 0.0;
  var w_acc = 0.0;
  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let at = clamp(p0 + vec2i(dx, dy), vec2i(0), max_probe);
      let geom = gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
      if (geom.normalValid.w <= 0.5) {
        continue;
      }
      let p_n = geom.normalValid.xyz;
      let n_dot = dot(p_n, surface_normal);
      let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
      let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
      let rel_lim = select(0.16, 0.38, n_dot >= 0.92 && plane_d <= 0.14);
      if (n_dot < 0.65 || rel_d > rel_lim || plane_d > plane_tol) {
        continue;
      }
      let basis = refl_gi_probe_basis(p_n);
      let local_raw = vec3f(
        dot(reflection_dir, basis[0]),
        dot(reflection_dir, basis[1]),
        max(dot(reflection_dir, p_n), 0.05)
      );
      let local_len2 = dot(local_raw, local_raw);
      if (!(local_len2 > 1e-8)) {
        continue;
      }
      let local_dir = local_raw * inverseSqrt(local_len2);
      let oct_uv = refl_gi_hemi_oct_encode(local_dir) * 0.5 + vec2f(0.5);
      let cell_px = clamp(oct_uv * oct_size_f, vec2f(0.5), vec2f(oct_size_f - 0.5));
      let atlas_uv = (vec2f(at) * oct_size_f + cell_px) / vec2f(oct_dims);
      let oct_val = textureSampleLevel(gi_oct_filtered, linear_sampler, atlas_uv, 0.0);
      if (oct_val.a < 0.0) {
        continue;
      }
      let rad709 = clamp(max(oct_val.rgb, vec3f(0.0)) * (1.0 / 1024.0), vec3f(0.0), vec3f(65000.0));
      if (!sssr_finite3(rad709)) {
        continue;
      }
      let bx = select(1.0 - pf.x, pf.x, dx == 1);
      let by = select(1.0 - pf.y, pf.y, dy == 1);
      let nd2 = n_dot * n_dot;
      let w = max(bx * by, 0.01) * (nd2 * nd2);
      rad_acc += rad709 * w;
      sky_acc += saturate(oct_val.a) * w;
      w_acc += w;
    }
  }
  if (w_acc <= 1e-5) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return vec4f(rad_acc / w_acc, saturate(sky_acc / w_acc));
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let ray_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (ray_idx >= work_args.trace_args.w || ray_idx >= arrayLength(&trace_queue_in)) {
    return;
  }
  let packed_xy = trace_queue_in[ray_idx];
  let work_xy = vec2u(packed_xy & 0xffffu, packed_xy >> 16u);
  if (!all(work_xy < frame.work.xy)) {
    return;
  }
  let work_idx = sssr_work_index(work_xy);
  let surf = work_surface_in[work_idx];
  let chosen_pixel = sssr_work_pixel(surf);
  let chosen_normal = sssr_work_normal(surf);
  let chosen_alpha = sssr_work_alpha(surf);
  let chosen_lobe = sssr_work_lobe(surf);
  let chosen_z = surf.z;
  let checkerboard = (frame.work.w & 2u) != 0u;

  let uv = sssr_uv(vec2i(chosen_pixel));
  let origin = vec3f(uv, chosen_z);
  let view_origin = sssr_unproject(origin, frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let view_normal = sssr_normalize((frame.view * vec4f(chosen_normal, 0.0)).xyz);
  let raw_rnd = sssr_blue_noise(work_xy, frame.state.x);
  // Trim extreme GGX Cauchy tail on mirrors (top 5% -> eliminates off-axis firefly pinpricks
  // while keeping 0.6 deg mirror sharpness) and 30% on rough surfaces (r > 0.15).
  let trim = select(0.95, 0.70, chosen_alpha > 0.0225);
  let rnd = vec2f(raw_rnd.x * trim, raw_rnd.y);
  let reflected_view = sssr_reflection(normalize(view_origin), view_normal, chosen_alpha, rnd);
  // Clip ray endpoint in front of camera near plane so glossy surfaces < 1 m from camera never
  // divide by clip.w <= 0 and march 180 degrees backwards across the screen.
  var ray_step_v = 1.0;
  let min_z_end = min(view_origin.z * 0.5, -0.05);
  if (view_origin.z + reflected_view.z > min_z_end && reflected_view.z > 1e-4) {
    ray_step_v = max((min_z_end - view_origin.z) / reflected_view.z, 1e-3);
  }
  let ray_dir_ss = sssr_project(view_origin + reflected_view * ray_step_v, frame.projection) - origin;
  let world_dir = sssr_normalize((frame.inv_view * vec4f(reflected_view, 0.0)).xyz);

  let hit = sssr_march(origin, ray_dir_ss, chosen_alpha);
  var confidence = sssr_validate(hit, uv, world_dir);
  var distance = sssr_endpoint_length(hit, view_origin);
  if (distance < 0.0) {
    confidence = 0.0;
  }

  var hit_rad709 = vec3f(0.0);
  let exp_cur = current_exposure[0];
  if (confidence > 0.0 && frame.state.y != 0u) {
    let hit_clip_inv = frame.inv_view_projection * vec4f(
      hit.position.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit.position.z, 1.0);
    let hit_world = hit_clip_inv.xyz / hit_clip_inv.w;
    let prev_clip = frame.prev_lit_view_projection * vec4f(hit_world, 1.0);
    if (prev_clip.w > 0.05) {
      let prev_ndc = prev_clip.xyz / prev_clip.w;
      let prev_uv = vec2f(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
      if (all(prev_uv >= vec2f(0.0)) && all(prev_uv < vec2f(1.0)) && prev_ndc.z > 0.0 && prev_ndc.z <= 1.0) {
        let lit_dims = textureDimensions(prev_lit_hdr, 0);
        let lit_pos = prev_uv * vec2f(lit_dims);
        let max_cell = vec2i(lit_dims) - vec2i(1);
        let rel_tol = clamp(0.06 + 0.002 * prev_clip.w, 0.06, 0.18);
        var best_cell = clamp(vec2i(lit_pos), vec2i(0), max_cell);
        var best_err = 1e9;
        let center_pz = textureLoad(prev_lit_depth, best_cell, 0).x;
        if (center_pz > 0.0) {
          best_err = abs(center_pz - prev_ndc.z) / max(center_pz, prev_ndc.z);
        }
        // Only fall back to 2x2 disambiguation when center texel fails depth match (cuts 75% of prev_lit_depth loads).
        if (best_err > rel_tol) {
          let base_cell = vec2i(floor(lit_pos - vec2f(0.5)));
          for (var dy = 0; dy <= 1; dy++) {
            for (var dx = 0; dx <= 1; dx++) {
              let c = clamp(base_cell + vec2i(dx, dy), vec2i(0), max_cell);
              let pz = textureLoad(prev_lit_depth, c, 0).x;
              if (pz > 0.0) {
                let err = abs(pz - prev_ndc.z) / max(pz, prev_ndc.z);
                if (err < best_err) {
                  best_err = err;
                  best_cell = c;
                }
              }
            }
          }
        }
        if (best_err <= rel_tol) {
          let num_mips = textureNumLevels(prev_lit_hdr);
          var sample = vec4f(0.0);
          if (num_mips > 1u && chosen_alpha >= 0.01) {
            let lod = clamp(log2(max(1.0, distance * chosen_alpha * 12.0)), 0.0, f32(num_mips - 1u));
            sample = textureSampleLevel(prev_lit_hdr, linear_sampler, prev_uv, lod);
            if (!(sample.a > 0.5)) {
              sample = textureLoad(prev_lit_hdr, best_cell, 0);
            }
          } else {
            sample = textureLoad(prev_lit_hdr, best_cell, 0);
          }
          if (sample.a > 0.5) {
            hit_rad709 = max(sample.rgb, vec3f(0.0)) * exp_cur;
            ${
              air
                ? `if (atmosphere.aerial_disabled == 0u && atmosphere.diagnostic_mode == 0u && (distance >= 12.0 || (frame.work.w & 1u) != 0u)) {
              var seg_inscatter = vec3f(0.0);
              var seg_trans = vec3f(1.0);
              if (distance >= 12.0) {
                let start_km = atmosphere_world_to_planet_radius(world_origin, atmosphere.world_to_unit, atmosphere.bottom_radius);
                let end_km = atmosphere_world_to_planet_radius(hit_world, atmosphere.world_to_unit, atmosphere.bottom_radius);
                let transport = atmosphere_aerial_lookup_offset(
                  hit.position.xy,
                  start_km,
                  end_km,
                  atmosphere.aerial_start_distance_km,
                  atmosphere,
                  air_transmittance,
                  air_aerial_lut,
                  air_sampler
                );
                seg_inscatter = transport.inscattering * atmosphere.sky_luminance_scale;
                seg_trans = transport.transmittance;
              }
              ${
                fog
                  ? `if ((frame.work.w & 1u) != 0u && fog_is_froxel_enabled(fog_params)) {
                let hit_view_d = abs(sssr_unproject(hit.position, frame.inv_projection).z) * frame.physical.x;
                let fog_opt = fog_sample_froxel(hit.position.xy, hit_view_d, fog_params, fog_froxel_lut, air_sampler);
                seg_inscatter = fog_opt.inscattering + fog_opt.transmittance * seg_inscatter;
                seg_trans *= fog_opt.transmittance;
              }`
                  : ""
              }
              hit_rad709 = seg_inscatter * exp_cur + seg_trans * hit_rad709;
            }`
                : ""
            }
          } else {
            confidence = 0.0;
          }
        } else {
          confidence = 0.0;
        }
      } else {
        confidence = 0.0;
      }
    } else {
      confidence = 0.0;
    }
  } else if (confidence > 0.0) {
    confidence = 0.0;
  }

  var final_rad709_premul = hit_rad709 * confidence;
  var final_conf = confidence;
  var store_alpha = final_conf;
  var mirror_covered = false;

  // Continuous miss fallback across the ENTIRE active SSSR roughness range (closes the r=0.16..0.35 dead-zone):
  // - Mirrors (r < 0.16): 2x2 temporal-leader HW-SDF trace + adaptive footprint origin bias (0.025..0.065 m)
  //   preserving partial HiZ hits smoothly instead of zeroing 0 < conf < 0.25.
  // - Glossy misses (r in [0.16, maxRoughness]): directional 2x2 bilinear GI oct probe lookup smoothly
  //   bridges HiZ misses into Pass 2B GI specular without ever emitting black (0,0,0,0) holes.
  if (final_conf < 0.99 && frame.physical.z > 0.5) {
    let is_mirror = chosen_alpha < 0.026;
    let want_mirror_sdf = is_mirror && final_conf < 0.25 && frame.physical.w > 0.5;
    let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir);
    let miss_w = 1.0 - final_conf;
    if (want_mirror_sdf) {
      let leader_x = (frame.state.x ^ (frame.state.x >> 1u)) & 1u;
      let leader_y = (frame.state.x >> 1u) & 1u;
      let is_mirror_leader = ((work_xy.x & 1u) == leader_x) && ((work_xy.y & 1u) == leader_y);
      if (gi_oct.a >= 0.0) {
        let fb_blend = 0.35 * miss_w;
        final_rad709_premul += gi_oct.rgb * (exp_cur * fb_blend);
        final_conf = clamp(final_conf + fb_blend, 0.0, 1.0);
        if (distance < 0.0) {
          distance = 6.0;
        }
      }
      if (is_mirror_leader) {
        let q_cap = min(frame.capacity.w, arrayLength(&mirror_queue_out));
        let m_slot = atomicAdd(&counts[1], 1u);
        if (m_slot < q_cap) {
          let mirror_bias = clamp(abs(view_origin.z) * 0.008, 0.025, 0.065);
          let mirror_origin = world_origin + chosen_normal * mirror_bias + world_dir * (mirror_bias * 0.45);
          let packed_tile = (work_xy.x & 0xffffu) | ((work_xy.y & 0xffffu) << 16u);
          let alpha16 = pack2x16float(vec2f(chosen_alpha, 0.0)) & 0xffffu;
          let sky_vis = select(1.0, gi_oct.a, gi_oct.a >= 0.0);
          let sky_u8 = u32(round(clamp(sky_vis, 0.0, 1.0) * 255.0)) & 0xffu;
          mirror_queue_out[m_slot] = SssrMirrorItem(
            mirror_origin,
            packed_tile,
            world_dir,
            1u | (sky_u8 << 8u) | (alpha16 << 16u)
          );
          mirror_covered = true;
        }
        store_alpha = final_conf;
      } else {
        mirror_covered = true;
        store_alpha = -(final_conf + 1.0);
      }
    } else if (gi_oct.a >= 0.0) {
      let max_a = max(frame.settings.x, 0.06);
      let rough_t = smoothstep(0.026, max_a, chosen_alpha);
      let gi_blend = mix(0.85, 0.55, rough_t) * miss_w;
      final_rad709_premul += gi_oct.rgb * (exp_cur * gi_blend);
      final_conf = clamp(final_conf + gi_blend, 0.0, 1.0);
      store_alpha = final_conf;
      if (distance < 0.0) {
        distance = 6.0;
      }
    }
  }

  textureStore(
    raw_out,
    vec2i(work_xy),
    vec4f(clamp(sssr_to2020(final_rad709_premul), vec3f(0.0), vec3f(65504.0)), store_alpha)
  );
  textureStore(ray_length_out, vec2i(work_xy), vec4f(clamp(distance, -1.0, 65000.0), 0.0, 0.0, 0.0));
  if (frame.state.w == 1u) {
    debug_values[work_idx] = select(final_conf, 1.0, mirror_covered);
  } else if (frame.state.w == 3u) {
    debug_values[work_idx] = select(2.0, 4.0, chosen_lobe == 1u);
  } else if (frame.state.w == 5u) {
    debug_values[work_idx] = distance;
  }
}
`;
}

/** Pass Scope 1B (`Refl/PrepareIndirect`, 1 workgroup inside Pass Scope 1). */
export function reflPrepareIndirectWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: SssrIndirectWork;

@compute @workgroup_size(1)
fn main() {
  let active_tiles = counts[0];
  let mirror_count = min(counts[1], frame.capacity.w);
  let mirror_groups = (mirror_count + 63u) / 64u;
  args.mirror_args = vec4u(mirror_groups, select(0u, 1u, mirror_groups > 0u), select(0u, 1u, mirror_groups > 0u), mirror_count);

  let max_x = max(frame.capacity.y, 1u);
  let dt_x = min(active_tiles, max_x);
  let dt_y = select(0u, (active_tiles + max(dt_x, 1u) - 1u) / max(dt_x, 1u), active_tiles != 0u);
  args.denoise_args = vec4u(dt_x, dt_y, select(0u, 1u, active_tiles != 0u), active_tiles);

  let trace_count = counts[2];
  let trace_groups = (trace_count + 63u) / 64u;
  let tr_x = min(trace_groups, max_x);
  let tr_y = select(0u, (trace_groups + max(tr_x, 1u) - 1u) / max(tr_x, 1u), trace_groups != 0u);
  args.trace_args = vec4u(tr_x, tr_y, select(0u, 1u, trace_groups != 0u), trace_count);
}
`;
}

/** Pass Scope 1C (`Refl/MirrorSdfTrace`, indirect inside Pass Scope 1):
 * Traces 1 HW-trilinear r8unorm 3D SDF ray per 4x2 mirror-miss subtile (r < 0.15) -> SurfaceCache / Sky
 * (preserving Anchor A3: Unknown leaves raw untouched so Pass 2B keeps GI/IBL baseline). */
export function reflMirrorSdfTraceWgsl(
  physical: boolean,
  requireTier1Directive = false
): string {
  const tier1 = requireTier1Directive ? "requires texture_formats_tier1;\n" : "";
  return /* wgsl */ `${tier1}
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${giWorldEnvironmentWgsl(physical)}
${SSSR_FRAME_WGSL}
${SSSR_COLOR_WGSL}
${SSSR_MIRROR_ITEM_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}

@group(3) @binding(0) var<storage, read> mirror_queue: array<SssrMirrorItem>;
@group(3) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(3) @binding(2) var<storage, read> current_exposure: array<f32>;
@group(3) @binding(3) var<uniform> frame: SssrFrame;
@group(3) @binding(4) var raw_out: texture_storage_2d<rgba16float, write>;
@group(3) @binding(5) var ray_length_out: texture_storage_2d<r16float, write>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let count = work_args.mirror_args.w;
  if (id.x >= count || id.x >= arrayLength(&mirror_queue)) {
    return;
  }
  let item = mirror_queue[id.x];
  let item_alpha = unpack2x16float(item.mask_alpha >> 16u).x;
  let mirror_fine_max = select(3.0, GI_WORLD_TRACE_FINE_RADIUS, item_alpha < 0.01);
  let mirror_t_max = select(42.0, 64.0, item_alpha < 0.01);
  let hit = gi_world_trace_cone(item.origin, item.direction, mirror_t_max, mirror_fine_max);
  var rad709 = vec3f(0.0);
  var dist = -1.0;
  var valid = false;
  if (hit.kind == ${GI_WORLD_TRACE_KIND.hit}u) {
    var sc = gi_world_radiance_bilinear(hit.position, hit.normal);
    if (!sc.ready) {
      // Snap back from the 0.06 m SDF hitEps stand-off onto the true surface voxel when the
      // air-side adjacent voxel has not been birthed or is void.
      sc = gi_world_radiance_bilinear(hit.position - hit.normal * 0.06, hit.normal);
    }
    if (sc.ready) {
      rad709 = max(sc.Lo, vec3f(0.0));
      dist = min(max(hit.t, 0.0), 65000.0);
      valid = true;
    }
  } else if (hit.kind == ${GI_WORLD_TRACE_KIND.escape}u) {
    // Ray geometrically escaped the World SDF into the sky: use unattenuated environment radiance
    // without re-multiplying by hemisphere-average sky_vis (eliminates indoor chrome double-darkening).
    rad709 = max(gi_environment(item.origin, item.direction), vec3f(0.0));
    dist = 512.0;
    valid = true;
  }
  if (!valid) {
    return;
  }
  let rad2020 = clamp(sssr_to2020(rad709 * current_exposure[0]), vec3f(0.0), vec3f(65504.0));
  let base_x = item.packed_tile & 0xffffu;
  let base_y = item.packed_tile >> 16u;
  let mask = item.mask_alpha & 0xffu;
  for (var b = 0u; b < 8u; b++) {
    if ((mask & (1u << b)) != 0u) {
      let px = vec2u(base_x + (b & 3u), base_y + (b >> 2u));
      if (all(px < frame.work.xy)) {
        textureStore(raw_out, vec2i(px), vec4f(rad2020, 1.0));
        textureStore(ray_length_out, vec2i(px), vec4f(dist, 0.0, 0.0, 0.0));
      }
    }
  }
}
`;
}

export const SSSR_INTERSECT_WGSL = reflTraceHizWgsl();
