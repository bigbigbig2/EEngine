import { FOG_TYPES_AND_SAMPLING_WGSL } from "../fog.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../atmosphere/runtime.js";
import { SPARSE_CLOSURE_POOL_READ_WGSL } from "../../gpu/SparseTileClosurePoolAbi.js";
import {
  OPAQUE_DEFERRED_FLAG_COAT
} from "../deferred_surface_read.js";
import {
  SSSR_INDIRECT_LAYOUT_WGSL,
  SSSR_MIRROR_ITEM_WGSL,
} from "../../render/reflections/SssrAbi.js";
import { SSSR_COLOR_WGSL, SSSR_FRAME_WGSL, SSSR_MATH_WGSL, SSSR_VNDF_WGSL } from "./sssr_common.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "../gi/gi_world_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../gi/gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "../gi/gi_world_environment.js";
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "../native/native_environment_sample.js";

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
${SPARSE_CLOSURE_POOL_READ_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var<storage, read> deferred_closure_pool: array<vec4u>;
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
  if (has_coat_flag && closure_pool_active()) {
    let s1 = closure_pool_load_slab1(pixel);
    if (closure_slab1_coat_weight(s1) > 0.02) {
      let coat_r = closure_slab1_coat_roughness(s1);
      let coat_alpha = coat_r * coat_r;
      if (coat_alpha < max_alpha) {
        let base_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
        c.normal = closure_slab1_coat_normal(s1, base_n);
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

    let m4_refl = (frame.work.w & 8u) == 0u;
    let want_trace_slot = !checkerboard || (((work_xy.x ^ work_xy.y ^ frame.state.x) & 1u) == 0u);
    var skip_sky = false;
    var hzb_flat = scale == 1u;
    var flat_block = scale == 1u || (!m4_refl && !want_trace_slot);
    if (scale == 2u) {
      let hzb_dims = textureDimensions(depth_hierarchy, 0);
      if (all(work_xy < hzb_dims)) {
        let hzb = textureLoad(depth_hierarchy, vec2i(work_xy), 0).xy;
        if (!(hzb.y > 0.0)) {
          skip_sky = true;
        } else if (hzb.x > 0.0 && (hzb.y - hzb.x) <= hzb.y * 0.015) {
          hzb_flat = true;
          flat_block = true;
        }
      }
    }

    if (!skip_sky) {
      if (flat_block) {
        chosen = sssr_read_mrt_candidate(chosen_pixel);
      }
      if (!flat_block || (m4_refl && scale == 2u && !chosen.eligible)) {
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
    // M4 (§7.3 A, 2026-12-11): trace 100% of smooth mirrors (r < 0.12 -> alpha < 0.0144) and curved
    // non-flat silhouettes (!hzb_flat, e.g. Chrome / Gold / Clearcoat spheres) every frame so sharp
    // doorway reflections never exhibit 4-px/8-px even-odd checkerboard column steps (S2 t1-specular-floor)
    // and curved sphere rims never drop 50% of work pixels to untraced black holes.
    let force_full_trace = m4_refl && (chosen.alpha < 0.0144 || !hzb_flat);
    let traced = chosen.eligible && (want_trace_slot || force_full_trace);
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
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${air ? ATMOSPHERE_RUNTIME_WGSL : ""}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL : ""}

struct ReflGiProbeGeom {
  positionDepth: vec4f,
  normalValid: vec4f,
}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var depth_hierarchy: texture_2d<f32>;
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
@group(2) @binding(9) var env_specular_atlas: texture_2d<f32>;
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
  // Keep mip=0 start for smooth/satin surfaces (r < 0.20 under M4) so marble/puddles never self-intersect mip 1;
  // under M4 give low-rate (half-res) rough rays the full 48-step budget so reflections reach across 1080p rooms.
  let m4_march = (frame.work.w & 8u) == 0u;
  let is_rough = alpha >= select(0.0225, 0.04, m4_march);
  var mip = select(0, 1, is_rough && frame.dimensions.z >= 1u);
  let rough_steps = select(
    select(28u, 20u, frame.work.z == 1u),
    select(frame.capacity.z, 28u, frame.work.z == 1u),
    m4_march
  );
  let max_steps = select(frame.capacity.z, min(frame.capacity.z, rough_steps), is_rough);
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

fn refl_gi_probe_local(n: vec3f, dir: vec3f) -> vec3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return vec3f(dot(dir, t), dot(dir, bit), max(dot(dir, n), 0.05));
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
  reflection_dir: vec3f,
  inv_oct_scale: f32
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
  let pf_lin = clamp(p_grid - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let m4_pf = (frame.work.w & 8u) == 0u;
  let pf = select(pf_lin, pf_lin * pf_lin * (vec2f(3.0) - 2.0 * pf_lin), m4_pf);
  let max_probe = vec2i(probe_dims) - vec2i(1);
  let plane_tol = max(0.18, view_depth * 0.04);

  let m4_oct = (frame.work.w & 8u) == 0u;
  let min_oct_nd = select(0.65, 0.52, m4_oct);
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
      if (n_dot < min_oct_nd || rel_d > rel_lim || plane_d > plane_tol) {
        continue;
      }
      let bx = select(1.0 - pf.x, pf.x, dx == 1);
      let by = select(1.0 - pf.y, pf.y, dy == 1);
      let nd2 = n_dot * n_dot;
      let w_geom = smoothstep(0.52, 0.76, n_dot) *
        (1.0 - smoothstep(rel_lim * 0.65, rel_lim, rel_d)) *
        (1.0 - smoothstep(plane_tol * 0.65, plane_tol, plane_d));
      let w = select(max(bx * by, 0.01) * (nd2 * nd2), (bx * by) * w_geom * (nd2 * nd2), m4_oct);
      let local_raw = refl_gi_probe_local(p_n, reflection_dir);
      let local_len2 = dot(local_raw, local_raw);
      if (w <= 1e-6 || !(local_len2 > 1e-8)) {
        continue;
      }
      let local_dir = local_raw * inverseSqrt(local_len2);
      let oct_uv = refl_gi_hemi_oct_encode(local_dir) * 0.5 + vec2f(0.5);
      let cell_px = clamp(oct_uv * oct_size_f, vec2f(0.5), vec2f(oct_size_f - 0.5));
      let atlas_uv = (vec2f(at) * oct_size_f + cell_px) / vec2f(oct_dims);
      let oct_val = textureSampleLevel(gi_oct_filtered, linear_sampler, atlas_uv, 0.0);
      let rad709 = clamp(max(oct_val.rgb, vec3f(0.0)) * inv_oct_scale, vec3f(0.0), vec3f(65000.0));
      if (oct_val.a >= 0.0 && sssr_finite3(rad709)) {
        rad_acc += rad709 * w;
        sky_acc += saturate(oct_val.a) * w;
        w_acc += w;
      }
    }
  }
  if (w_acc <= 1e-5 && m4_oct) {
    // M4 (§7.3 A, 2026-12-11): curved sphere silhouettes (Chrome / Gold / Clearcoat paint, r ~ 0.45-0.55 m)
    // frequently straddle the 16 px screen-probe grid with n_dot in [0.20, 0.65); scan 3x3 relaxed on-surface
    // probes with C0-continuous distance fade so round(p_grid) never introduces 16 px / 8 px step boundaries.
    let center_p = vec2i(round(p_grid));
    let wide_plane_tol = max(0.45, view_depth * 0.08);
    for (var wy = -1; wy <= 1; wy++) {
      for (var wx = -1; wx <= 1; wx++) {
        let at = clamp(center_p + vec2i(wx, wy), vec2i(0), max_probe);
        let geom = gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
        if (geom.normalValid.w <= 0.5) {
          continue;
        }
        let p_n = geom.normalValid.xyz;
        let n_dot = dot(p_n, surface_normal);
        let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
        let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
        if (n_dot < 0.20 || rel_d > 0.38 || plane_d > wide_plane_tol) {
          continue;
        }
        let dp = vec2f(at) - p_grid;
        let k_spat = smoothstep(1.5, 0.35, max(abs(dp.x), abs(dp.y))) / (1.0 + dot(dp, dp));
        let w_geom = smoothstep(0.20, 0.45, n_dot) *
          (1.0 - smoothstep(0.24, 0.38, rel_d)) *
          (1.0 - smoothstep(wide_plane_tol * 0.65, wide_plane_tol, plane_d));
        let nd_pos = max(n_dot, 0.05);
        let w = k_spat * w_geom * (nd_pos * nd_pos) / (1.0 + rel_d * 12.0);
        let local_raw = refl_gi_probe_local(p_n, reflection_dir);
        let local_len2 = dot(local_raw, local_raw);
        if (w <= 1e-6 || !(local_len2 > 1e-8)) {
          continue;
        }
        let local_dir = local_raw * inverseSqrt(local_len2);
        let oct_uv = refl_gi_hemi_oct_encode(local_dir) * 0.5 + vec2f(0.5);
        let cell_px = clamp(oct_uv * oct_size_f, vec2f(0.5), vec2f(oct_size_f - 0.5));
        let atlas_uv = (vec2f(at) * oct_size_f + cell_px) / vec2f(oct_dims);
        let oct_val = textureSampleLevel(gi_oct_filtered, linear_sampler, atlas_uv, 0.0);
        let rad709 = clamp(max(oct_val.rgb, vec3f(0.0)) * inv_oct_scale, vec3f(0.0), vec3f(65000.0));
        if (oct_val.a >= 0.0 && sssr_finite3(rad709)) {
          rad_acc += rad709 * w;
          sky_acc += saturate(oct_val.a) * w;
          w_acc += w;
        }
      }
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
  // Trim extreme GGX Cauchy tail: tight core on mirrors (r < 0.07) so narrow light strips render crisp;
  // under M4 full-range World-SDF + unbiased temporal integration, retain 0.82..0.92 of the Heitz GGX VNDF
  // lobe on glossy floors and metals (r in [0.07, 0.55]) so grazing rays reach high windows and sunlit walls.
  let m4_trim = (frame.work.w & 8u) == 0u;
  let trim_legacy = select(select(0.70, 0.45, chosen_alpha < 0.09), 0.20, chosen_alpha < 0.0049);
  let trim_m4 = select(select(0.88, 0.65, chosen_alpha < 0.04), 0.25, chosen_alpha < 0.0049);
  let trim = select(trim_legacy, trim_m4, m4_trim);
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
  var hit_surf_world = world_origin;
  var hit_surf_axis = 2u;
  var hit_has_surf = false;
  let exp_cur = current_exposure[0];
  let m4_refl = (frame.work.w & 8u) == 0u;
  if (confidence > 0.0 && frame.state.y != 0u) {
    let hit_px = sssr_clamp(vec2i(hit.position.xy * vec2f(frame.dimensions.xy)));
    let hit_surf_z = textureLoad(final_depth, hit_px, 0);
    let use_surf_z = m4_refl && hit_surf_z > 0.0 && hit_surf_z <= 1.0;
    let hit_z_proj = select(hit.position.z, hit_surf_z, use_surf_z);
    let hit_clip_inv = frame.inv_view_projection * vec4f(
      hit.position.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit_z_proj, 1.0);
    let hit_world = hit_clip_inv.xyz / hit_clip_inv.w;
    if (use_surf_z) {
      hit_surf_world = hit_world;
      hit_has_surf = true;
      let hit_rt2 = textureLoad(gbuf_rt2, hit_px, 0).xy;
      let hit_sn = select(
        -world_dir,
        deferred_oct_decode(unpack2x16snorm(hit_rt2.x)),
        deferred_is_valid_pixel(hit_rt2.y, frame.dimensions.w)
      );
      let ha = abs(hit_sn);
      if (ha.x >= ha.y && ha.x >= ha.z) {
        hit_surf_axis = select(1u, 0u, hit_sn.x >= 0.0);
      } else if (ha.y >= ha.z) {
        hit_surf_axis = select(3u, 2u, hit_sn.y >= 0.0);
      } else {
        hit_surf_axis = select(5u, 4u, hit_sn.z >= 0.0);
      }
    }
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
          let m4_hiz_sample = (frame.work.w & 8u) == 0u;
          let num_mips = textureNumLevels(prev_lit_hdr);
          var sample = vec4f(0.0);
          if (m4_hiz_sample || (num_mips > 1u && chosen_alpha >= 0.01)) {
            let lod_scale = select(12.0, 4.0, m4_hiz_sample);
            let max_lod = select(f32(num_mips - 1u), min(2.0, f32(num_mips - 1u)), m4_hiz_sample);
            let lod = select(
              0.0,
              clamp(log2(max(1.0, distance * chosen_alpha * lod_scale)), 0.0, max_lod),
              num_mips > 1u && chosen_alpha >= 0.01
            );
            sample = textureSampleLevel(prev_lit_hdr, linear_sampler, prev_uv, lod);
            // At mip 0 valid opaque texels store alpha = 1.0 + viFraction in [1.0, 2.0] while invalid/sky
            // texels store 0.0; at mip >= 1 valid texels store alpha = 1.0 so sample.a is exact valid coverage.
            let min_valid_a = select(0.5, select(0.35, 0.99, lod < 0.95), m4_hiz_sample);
            if (!(sample.a >= min_valid_a)) {
              sample = textureLoad(prev_lit_hdr, best_cell, 0);
            } else if (m4_hiz_sample && lod >= 0.95 && sample.a < 0.999) {
              sample = vec4f(sample.rgb / max(sample.a, 0.35), 1.0);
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

  // Continuous miss fallback across the ENTIRE active SSSR roughness range:
  // - M4 (§7.3 A, 2026-12-11): extends World-SDF fallback across all active SSSR roughnesses
  //   (chosen_alpha < frame.settings.x, covering Gold sphere r=0.32 & satin floors) whenever final_conf < 0.85,
  //   pre-fills full-energy 1.0 * miss_w directional probe radiance (zero 0.55..0.85 damping), and packs
  //   (hiz_conf, hiz_premul) so Refl/MirrorSdfTrace composes c_hiz * L_hiz + (1 - c_hiz) * L_world
  //   convexly without an alpha = 1.0 overwrite or final_conf = 0.25 step cliff.
  let want_hiz_glint = m4_refl && hit_has_surf && final_conf >= 0.85 && chosen_alpha < frame.settings.x && frame.physical.w > 0.5;
  if ((final_conf < 0.99 || want_hiz_glint) && frame.physical.z > 0.5) {
    let inv_oct_scale = 1.0 / clamp(exp_cur, 1.0e-4, 1.0e4);
    let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir, inv_oct_scale);
    let oct_sky_rad = select(
      vec3f(0.0),
      gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, sqrt(max(chosen_alpha, 0.0))),
      gi_oct.a > 1.0e-4 && textureDimensions(env_specular_atlas, 0).x > 1u
    );
    let oct_total_rad = gi_oct.rgb + oct_sky_rad;
    let miss_w = 1.0 - final_conf;
    if (m4_refl) {
      let hiz_conf = final_conf;
      let hiz_premul_exp = final_rad709_premul;
      let want_sdf = chosen_alpha < frame.settings.x && hiz_conf < 0.85 && frame.physical.w > 0.5;
      let want_glint = !want_sdf && want_hiz_glint;
      var on_screen_sky = false;
      if (want_sdf && hiz_conf <= 0.0 && hit.endpoint_valid != 0u && distance >= 32.0 && world_dir.y > 0.01) {
        // Exact projective frustum-convexity sky check: both world_origin and hit.position (walked >= 32 m in mip-0
        // HiZ with surface_z < ray_z everywhere) lie inside the view frustum; if a 5-tap 2 px cross at hit.position.xy
        // hits G-buffer sky (z == 0), the 3D ray escaped through an on-screen skylight/window with 1-px precision.
        let far_uv = hit.position.xy;
        if (all(far_uv > vec2f(0.01)) && all(far_uv < vec2f(0.99))) {
          let far_px = sssr_clamp(vec2i(far_uv * vec2f(frame.dimensions.xy)));
          let z0 = textureLoad(final_depth, far_px, 0);
          let z1 = textureLoad(final_depth, sssr_clamp(far_px + vec2i(2, 0)), 0);
          let z2 = textureLoad(final_depth, sssr_clamp(far_px - vec2i(2, 0)), 0);
          let z3 = textureLoad(final_depth, sssr_clamp(far_px + vec2i(0, 2)), 0);
          let z4 = textureLoad(final_depth, sssr_clamp(far_px - vec2i(0, 2)), 0);
          on_screen_sky = max(z0, max(max(z1, z2), max(z3, z4))) <= 0.0;
        }
      }
      if (gi_oct.a >= 0.0) {
        final_rad709_premul += oct_total_rad * (exp_cur * miss_w);
        final_conf = 1.0;
        store_alpha = 1.0;
        if (distance < 0.0) {
          distance = -8.0;
        }
      }
      let q_cap = min(frame.capacity.w, arrayLength(&mirror_queue_out));
      let allow_glint = !want_glint || atomicLoad(&counts[1]) < ((q_cap * 3u) >> 2u);
      if ((want_sdf || want_glint) && allow_glint) {
        let m_slot = atomicAdd(&counts[1], 1u);
        if (m_slot < q_cap) {
          // Clear 0.10 m fine-SDF voxel hitEps (0.06 m) + half-voxel quantization on curved spheres
          // while tilting bias along world_dir so sphere bottom-contact rays never plunge underground.
          let mirror_bias = clamp(0.085 + abs(view_origin.z) * 0.008, 0.095, 0.16);
          let bias_dir = sssr_normalize(chosen_normal + world_dir * 0.45);
          let sdf_origin = world_origin + bias_dir * mirror_bias + world_dir * 0.025;
          let mirror_origin = select(sdf_origin, hit_surf_world, want_glint);
          let rough_u5 = u32(round(clamp(sqrt(max(chosen_alpha, 0.0)) / 0.63, 0.0, 1.0) * 31.0)) & 0x1fu;
          let axis_bits = select(0u, hit_surf_axis, want_glint);
          let packed_tile = (work_xy.x & 0xfffu) | ((work_xy.y & 0xfffu) << 12u) | (rough_u5 << 24u) | (axis_bits << 29u);
          let base_for_q = select(hiz_premul_exp, final_rad709_premul, want_glint);
          let packed_hiz = select(deferred_pack_rgb9e5(base_for_q), 0xffffffffu, on_screen_sky);
          let dir_scale = select(1.0 + clamp(hiz_conf, 0.0, 0.99), 3.0 + clamp(hiz_conf, 0.0, 0.999), want_glint);
          mirror_queue_out[m_slot] = SssrMirrorItem(
            mirror_origin,
            packed_tile,
            world_dir * dir_scale,
            packed_hiz
          );
          mirror_covered = want_sdf;
        }
      }
    } else if (final_conf < 0.99) {
      let want_sdf = chosen_alpha < 0.09 && final_conf < 0.25 && frame.physical.w > 0.5;
      if (want_sdf) {
        if (gi_oct.a >= 0.0) {
          let fb_blend = 0.80 * miss_w;
          final_rad709_premul += oct_total_rad * (exp_cur * fb_blend);
          final_conf = clamp(final_conf + fb_blend, 0.0, 1.0);
          if (distance < 0.0) {
            distance = 6.0;
          }
        }
        let q_cap = min(frame.capacity.w, arrayLength(&mirror_queue_out));
        let m_slot = atomicAdd(&counts[1], 1u);
        if (m_slot < q_cap) {
          let mirror_bias = clamp(abs(view_origin.z) * 0.011, 0.062, 0.11);
          let mirror_origin = world_origin + chosen_normal * mirror_bias + world_dir * 0.025;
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
      } else if (gi_oct.a >= 0.0) {
        let max_a = max(frame.settings.x, 0.06);
        let rough_t = smoothstep(0.026, max_a, chosen_alpha);
        let gi_blend = mix(0.85, 0.55, rough_t) * miss_w;
        final_rad709_premul += oct_total_rad * (exp_cur * gi_blend);
        final_conf = clamp(final_conf + gi_blend, 0.0, 1.0);
        store_alpha = final_conf;
        if (distance < 0.0) {
          distance = 6.0;
        }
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
@group(3) @binding(6) var prev_lit_hdr: texture_2d<f32>;
@group(3) @binding(7) var prev_lit_depth: texture_2d<f32>;
@group(3) @binding(8) var prev_lit_sampler: sampler;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let count = work_args.mirror_args.w;
  if (id.x >= count || id.x >= arrayLength(&mirror_queue)) {
    return;
  }
  let item = mirror_queue[id.x];
  let m4_refl = (frame.work.w & 8u) == 0u;
  if (!m4_refl) {
    let item_alpha = unpack2x16float(item.mask_alpha >> 16u).x;
    let mirror_t_max = select(144.0, 512.0, gi_world_trace_has_far());
    let hit = gi_world_trace_cone_coarse(item.origin, item.direction, mirror_t_max);
    var rad709 = vec3f(0.0);
    var dist = -1.0;
    var valid = false;
    if (hit.kind == ${GI_WORLD_TRACE_KIND.hit}u) {
      let hit_n = gi_world_hit_facing_normal(hit, item.direction);
      let is_dynamic_hit = (u32(hit.reserved3) & 8u) != 0u;
      let cache_p = select(gi_world_hit_cache_point(hit, item.direction), vec4f(hit.position, 0.0), is_dynamic_hit);
      var sc = gi_world_radiance_bilinear_ex(cache_p.xyz, hit_n, u32(cache_p.w + 0.5));
      if (!sc.ready && !is_dynamic_hit) {
        sc = gi_world_radiance_bilinear_lookup(hit.position, hit_n);
      }
      if (sc.ready || is_dynamic_hit) {
        rad709 = select(vec3f(0.0), max(sc.Lo, vec3f(0.0)), sc.ready);
        dist = min(max(hit.t, 0.0), 65000.0);
        valid = true;
      }
    } else if (hit.kind == ${GI_WORLD_TRACE_KIND.escape}u) {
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
    return;
  }

  // M4 (§7.3 A, 2026-12-11):
  // 1) Decode 1x1 work pixel, roughness, exact unit world_dir, hiz_conf, and hiz_premul_exp.
  // 2) Keep fine 0.10 m World SDF across room spans (8.05 m -> 5.5 m at r = 0.35, removing 3.0 m coarse cliff).
  // 3) On World-SDF hit, prioritize unoccluded front-facing on-screen PrevLitHistory reprojection (mip-filtered
  //    by cone footprint) before falling back to C1 normal-straddle-safe cone-filtered SurfaceCache radiance.
  // 4) Convexly compose hiz_premul + (1 - hiz_conf) * world_rad (alpha = 1.0) instead of alpha = 1 overwrite.
  let px = vec2u(item.packed_tile & 0xfffu, (item.packed_tile >> 12u) & 0xfffu);
  if (!all(px < frame.work.xy)) {
    return;
  }
  let item_r = f32((item.packed_tile >> 24u) & 0x1fu) * (0.63 / 31.0);
  let item_alpha = item_r * item_r;
  let dir_len = length(item.direction);
  let world_dir = item.direction / max(dir_len, 1.0e-6);
  if (dir_len >= 2.5) {
    let hiz_c = clamp(dir_len - 3.0, 0.0, 1.0);
    let hit_axis = (item.packed_tile >> 29u) & 7u;
    let cam_world = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
    let to_cam = cam_world - item.origin;
    let to_cam_dir = to_cam / max(length(to_cam), 1.0e-4);
    let delta_sun = gi_world_sun_spec_delta_at_axis(item.origin, -world_dir, to_cam_dir, item_r, hit_axis, false);
    if (max(delta_sun.x, max(delta_sun.y, delta_sun.z)) > 1.0e-4) {
      let base_exp = deferred_unpack_rgb9e5(item.mask_alpha);
      let combined_hiz = base_exp + delta_sun * (current_exposure[0] * hiz_c);
      let store_a = select(1.0, hiz_c, hiz_c >= 0.99);
      textureStore(raw_out, vec2i(px), vec4f(clamp(sssr_to2020(combined_hiz), vec3f(0.0), vec3f(65504.0)), store_a));
    }
    return;
  }
  let hiz_conf = clamp(dir_len - 1.0, 0.0, 0.99);
  let on_screen_sky = item.mask_alpha == 0xffffffffu;
  if (on_screen_sky) {
    let sky_rad = max(gi_environment(item.origin, world_dir), vec3f(0.0));
    let sky_2020 = clamp(sssr_to2020(sky_rad * current_exposure[0]), vec3f(0.0), vec3f(65504.0));
    textureStore(raw_out, vec2i(px), vec4f(sky_2020, 1.0));
    textureStore(ray_length_out, vec2i(px), vec4f(512.0, 0.0, 0.0, 0.0));
    return;
  }
  let hiz_premul_exp = deferred_unpack_rgb9e5(item.mask_alpha);

  // Keep fine 0.10 m World SDF active across the entire camera-centered resident fine window (2 * 8.05 m = 16.1 m;
  // GI_WORLD_TRACE_OUT_OF_WINDOW automatically hands off to coarse 0.50 m the instant worldPos exits the fine cube),
  // preventing 1.6 m window and doorway apertures from sealing shut on glossy/metallic spheres (up to r = 0.35).
  let mirror_fine_max = mix(GI_WORLD_TRACE_FINE_RADIUS * 3.0, 5.0, smoothstep(0.34, 0.55, item_r));
  // Exceed the full diagonal of the active clipmap (L1 139.4 m / L2 472.5 m) so sky rays never stop
  // short inside L2 air as CLEAR_TO_END/UNKNOWN instead of returning ESCAPE.
  let trace_t_max = select(144.0, 512.0, gi_world_trace_has_far());
  let cont_t_cap = select(42.0, GI_WORLD_TRACE_FAR_RADIUS, gi_world_trace_has_far());
  // Trace static Plane-1 World SDF first so Plane-2 clamps to hit.t (eliminates occluded OBB/mip0
  // work behind walls AND removes 12 live local_hit VGPRs across the 2-pass SDF march loop).
  var hit: GiWorldHit;
  var trace_origin = item.origin;
  var trace_max_t = trace_t_max;
  var trace_fine_max = mirror_fine_max;
  var base_t = 0.0;
  for (var trace_pass = 0u; trace_pass < 2u; trace_pass++) {
    hit = gi_world_trace_sdf_only(trace_origin, world_dir, trace_max_t, trace_fine_max, true);
    hit.t += base_t;
    if (
      trace_pass == 0u &&
      hit.kind == ${GI_WORLD_TRACE_KIND.unknown}u &&
      hit.steps >= GI_WORLD_TRACE_S_MAX &&
      hit.t > 2.0 &&
      hit.t < cont_t_cap
    ) {
      base_t = hit.t;
      trace_origin = item.origin + world_dir * base_t;
      trace_max_t = trace_t_max - base_t;
      trace_fine_max = 0.0;
      continue;
    }
    break;
  }
  let local_t_max = select(trace_t_max, hit.t, hit.kind == ${GI_WORLD_TRACE_KIND.hit}u);
  let local_hit = gi_world_trace_local_instances(item.origin, world_dir, local_t_max, 1.0, true);
  if (local_hit.kind == ${GI_WORLD_TRACE_KIND.hit}u && (hit.kind != ${GI_WORLD_TRACE_KIND.hit}u || local_hit.t <= hit.t)) {
    hit = local_hit;
  }
  var rad709 = vec3f(0.0);
  var store_dist = -1.0;
  var valid = false;

  if (hit.kind == ${GI_WORLD_TRACE_KIND.hit}u) {
    let hit_n = gi_world_hit_facing_normal(hit, world_dir);
    let surf_p = gi_world_hit_surface(hit, world_dir);
    let cone_radius = hit.t * item_r;
    var screen_rad709 = vec3f(0.0);
    var screen_w = 0.0;

    if (frame.state.y != 0u) {
      let cam_world = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
      let to_cam = cam_world - surf_p;
      let to_cam_len = length(to_cam);
      // Only accept PrevLitHistory when the hit surface faces the camera (prevents thin pillars/walls
      // from reading their camera-facing front side when the reflection ray struck their hidden back side).
      if (to_cam_len > 1.0e-4 && dot(hit_n, to_cam / to_cam_len) > 0.04) {
        let lit_dims = textureDimensions(prev_lit_hdr, 0);
        let max_cell = vec2i(lit_dims) - vec2i(1);
        // Coarse 0.50 m SDF hits (> 8.05 m from camera, e.g. atrium sunlit south brick wall & east green wall)
        // stop 0.15-0.40 m in front of the true triangle; test 3 push steps along -hit_n against prev_lit_depth
        // so PrevLitHistory locks onto the exact on-screen sunlit surface UV and depth.
        let push_steps = select(3u, 1u, hit.fine_level == 1u);
        var best_err = 1e9;
        var best_cell = vec2i(0);
        var best_uv = vec2f(0.5);
        var best_w = 1.0;
        var best_tol = 0.06;
        for (var ps = 0u; ps < push_steps; ps++) {
          let cand_p = surf_p - hit_n * (f32(ps) * 0.18);
          let prev_clip = frame.prev_lit_view_projection * vec4f(cand_p, 1.0);
          if (prev_clip.w <= 0.05) {
            continue;
          }
          let prev_ndc = prev_clip.xyz / prev_clip.w;
          let prev_uv = vec2f(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
          if (!(all(prev_uv > vec2f(0.002)) && all(prev_uv < vec2f(0.998)) && prev_ndc.z > 0.0 && prev_ndc.z <= 1.0)) {
            continue;
          }
          let rel_tol = select(
            clamp(0.10 + 0.006 * prev_clip.w, 0.10, 0.20),
            clamp(0.045 + 0.003 * prev_clip.w, 0.045, 0.10),
            hit.fine_level == 1u
          );
          let lit_pos = prev_uv * vec2f(lit_dims);
          let base_cell = vec2i(floor(lit_pos - vec2f(0.5)));
          for (var dy = 0; dy <= 1; dy++) {
            for (var dx = 0; dx <= 1; dx++) {
              let c = clamp(base_cell + vec2i(dx, dy), vec2i(0), max_cell);
              let pz = textureLoad(prev_lit_depth, c, 0).x;
              if (pz > 0.0) {
                let err = abs(pz - prev_ndc.z) / max(pz, prev_ndc.z);
                if (err <= rel_tol && err < best_err) {
                  best_err = err;
                  best_cell = c;
                  best_uv = prev_uv;
                  best_w = prev_clip.w;
                  best_tol = rel_tol;
                }
              }
            }
          }
        }
        if (best_err <= best_tol) {
          let num_mips = textureNumLevels(prev_lit_hdr);
          let cone_px = (cone_radius / max(best_w, 0.25)) * f32(lit_dims.y);
          let max_lod = min(2.0, f32(max(num_mips, 1u) - 1u));
          let lod = clamp(log2(max(1.0, cone_px * 0.25)), 0.0, max_lod);
          var sample = textureSampleLevel(prev_lit_hdr, prev_lit_sampler, best_uv, lod);
          let min_a = select(0.35, 0.99, lod < 0.95);
          if (!(sample.a >= min_a)) {
            sample = textureLoad(prev_lit_hdr, best_cell, 0);
          } else if (lod >= 0.95 && sample.a < 0.999) {
            sample = vec4f(sample.rgb / max(sample.a, 0.35), 1.0);
          }
          if (sample.a > 0.5) {
            let border = smoothstep(vec2f(0.002), vec2f(0.035), best_uv) *
              (vec2f(1.0) - smoothstep(vec2f(0.965), vec2f(0.998), best_uv));
            screen_w = border.x * border.y * (1.0 - smoothstep(best_tol * 0.65, best_tol, best_err));
            let to_cam_dir = to_cam / to_cam_len;
            let delta_sun_prev = gi_world_sun_spec_delta_at_axis(
              surf_p,
              -world_dir,
              to_cam_dir,
              item_r,
              gi_surface_cache_axis(hit_n),
              hit.fine_level == 0u
            );
            screen_rad709 = max(sample.rgb, vec3f(0.0)) + delta_sun_prev;
          }
        }
      }
    }

    let is_dynamic_hit = (u32(hit.reserved3) & 8u) != 0u;
    var cache_rad709 = vec3f(0.0);
    var cache_ready = false;
    if (screen_w < 0.999) {
      // Single inlined call site to gi_world_radiance_cone_ex (1..2 attempts): dynamic hits query
      // read-only (create = 0u) at hit.position; static hits try projected cache_p then hit.position.
      let cache_p = select(gi_world_hit_cache_point(hit, world_dir), vec4f(hit.position, 0.0), is_dynamic_hit);
      let max_attempts = select(2u, 1u, is_dynamic_hit);
      for (var attempt = 0u; attempt < max_attempts; attempt++) {
        let q_pos = select(hit.position, cache_p.xyz, attempt == 0u);
        let q_create = select(0u, u32(cache_p.w + 0.5), attempt == 0u);
        let sc = gi_world_radiance_cone_ex(q_pos, hit_n, -world_dir, item_r, cone_radius, q_create);
        if (sc.ready) {
          cache_rad709 = max(sc.Lo, vec3f(0.0));
          cache_ready = true;
          break;
        }
      }
    }

    let hit_dist = min(max(hit.t, 0.0), 60000.0);
    if (cache_ready && screen_w > 0.0) {
      rad709 = mix(cache_rad709, screen_rad709, screen_w);
      store_dist = -(hit_dist + 2.0);
      valid = true;
    } else if (screen_w > 0.0) {
      rad709 = screen_rad709;
      store_dist = -(hit_dist + 2.0);
      valid = true;
    } else if (cache_ready) {
      rad709 = cache_rad709;
      store_dist = -(hit_dist + 2.0);
      valid = true;
    } else if (is_dynamic_hit) {
      // Dynamic shutter / occluder hit off-screen: commit finite shadowed occluder instead of leaking sky.
      rad709 = vec3f(0.0);
      store_dist = -(hit_dist + 2.0);
      valid = true;
    }
  } else if (hit.kind == ${GI_WORLD_TRACE_KIND.escape}u) {
    rad709 = max(gi_environment(item.origin, world_dir), vec3f(0.0));
    store_dist = 512.0;
    valid = true;
  }

  if (!valid) {
    return;
  }
  let combined_exp = hiz_premul_exp + rad709 * (current_exposure[0] * (1.0 - hiz_conf));
  let rad2020 = clamp(sssr_to2020(combined_exp), vec3f(0.0), vec3f(65504.0));
  textureStore(raw_out, vec2i(px), vec4f(rad2020, 1.0));
  textureStore(ray_length_out, vec2i(px), vec4f(store_dist, 0.0, 0.0, 0.0));
}
`;
}

export const SSSR_INTERSECT_WGSL = reflTraceHizWgsl();
