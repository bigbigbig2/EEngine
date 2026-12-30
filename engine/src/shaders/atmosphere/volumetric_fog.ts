import {FOG_INCIDENT_WRITE_WGSL} from "./fog_incident.js";
import { giMissingLeafFeedbackWgsl } from "../gi/gi_missing_leaf_feedback.js";
/**
 * Godot 4 (volumetric_fog_process.glsl, MIT rev 40be60ed) + Hillaire (SIGGRAPH 2015) / Wronski (SIGGRAPH 2014)
 * 3D Temporal Froxel Volumetric Fog compute shaders.
 *
 * 2-Pass fused architecture (21.1 MiB at 160x90x64 balanced; 13.5 MiB at 128x72x64 performance; 0 MiB when off):
 * - Pass 1 (`VOLUMETRIC_FOG_INJECT_SCATTER_WGSL`):
 *   Godot 4 reprojection-first conditional jitter (16-frame 3D Halton + integer hash3f, jitter disabled on
 *   disoccluded frustum edges), dual-layer height fog + wind-drifted 3D noise + local ParticipatingMediaVolumes,
 *   direct sunlight (Transmittance * VSM * Cloud BSM * HG-Draine) + SkyIrradiance + 3D clustered LocalLights
 *   (LocalLightWork SPARSE mode + DIRECT fallback) + W6 lightning_flash, with NaN/Inf sanitization.
 * - Pass 2 (`VOLUMETRIC_FOG_INTEGRATE_WGSL`):
 *   Optional 5-tap XY spatial denoise cross filter + exact startDistance sub-slice masking +
 *   energy-conserving analytical Beer-Lambert raymarch accumulation along Z slices into the 3D Integrated Volume.
 */

import { LOCAL_LIGHT_TYPES_WGSL, localLightConsumerHelpersWgsl } from "../../gpu/GpuLocalLightWorkAbi.js";
import {
  LIGHT_DATABASE_READ_CHUNK,
  LIGHT_FLAG_TWO_SIDED,
  LIGHT_FLAG_SOURCE_SHADOW,
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR,
} from "../../gpu/LightDatabase.js";
import { MESH_SDF_BAND_BRIXELS_V1 } from "../../assets/MeshSdfFormatV1.js";
import {
  GI_SURFACE_CACHE_CAPACITY,
  GI_SURFACE_CACHE_D0,
  GI_SURFACE_CACHE_GEOMETRY_WORDS,
  GI_SURFACE_CACHE_IDENTITY_WORDS,
  GI_SURFACE_CACHE_INDIRECT_WORDS,
  GI_SURFACE_CACHE_KEY_EMPTY,
  GI_SURFACE_CACHE_LOCAL_WORDS,
  GI_SURFACE_CACHE_MATERIAL_WORDS,
  GI_SURFACE_CACHE_S0,
  GI_SURFACE_CACHE_STATE,
} from "../gi/gi_surface_cache.js";
import {
  GI_WORLD_SDF_ATLAS_GRID,
  GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS,
  GI_WORLD_SDF_COARSE_VOXEL,
  GI_WORLD_SDF_FAR_TABLE_DIM_XZ,
  GI_WORLD_SDF_FAR_TABLE_DIM_Y,
  GI_WORLD_SDF_FAR_VOXEL,
  GI_WORLD_SDF_PAGE_EMPTY,
  GI_WORLD_SDF_PAGE_SLOT_MASK,
  GI_WORLD_SDF_PAGE_UNKNOWN,
  GI_WORLD_SDF_TABLE_DIM,
  GI_WORLD_SDF_TABLE_SLOTS,
  GI_WORLD_SDF_TILE_BRIXELS,
  GI_WORLD_SDF_TILE_SPAN,
} from "../gi/gi_world_sdf.js";
import { GI_CORE8_ALPHA_FLAGS } from "../gi/gi_core8_alpha.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { vsmSamplingWgsl } from "../vsm/vsm_sampling.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "../gi/gi_cwbvh8.js";
import { cloudBindingsWgsl } from "../clouds.js";
import { SHARED_SHADOW_VOLUME_CONSUMER_WGSL } from "../lighting/shared_shadow_volume.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "./runtime.js";
import { FOG_CORE_TYPES_WGSL, FOG_TYPES_AND_SAMPLING_WGSL } from "./height_fog.js";
import { GLOBAL_WIND_TYPES_WGSL } from "./wind.js";
import {FOG_WORLD_DENSITY_WGSL} from "./fog_world_density.js";

/** R0.18 Fog explicit alpha queue ABI constants (single-pass full grid + on-demand brick overflow). */
export const FOG_ALPHA_ARGS_BYTES = 112;
export const FOG_ALPHA_NONEMPTY_ARGS_OFFSET = 32;
export const FOG_ALPHA_FROXEL_ARGS_OFFSET = 48;
export const FOG_ALPHA_OVERFLOW_A_OFFSET = 64;
export const FOG_ALPHA_OVERFLOW_B_OFFSET = 80;
export const FOG_ALPHA_TELEMETRY_OFFSET = 96;
export const FOG_ALPHA_RAY_PAYLOAD_VEC4S = 1;
export const FOG_ALPHA_FROXEL_RECORD_VEC4S = 4;
export const FOG_ALPHA_ARGS_RESET = new Uint32Array([
  0, 1, 1, 0, // [0..3]: GiCore8AlphaTrace 64-wide dispatch + ray count
  0, 1, 1, 0, // [4..7]: GiCore8AlphaTrace 32-wide material dispatch + overflow ray count
  0, 1, 1, 0, // [8..11]: GiCore8AlphaTrace non-empty gate
  0, 1, 1, 0, // [12..15]: ResolveAlphaFroxels 64-wide dispatch + froxel count
  0, 1, 1, 0, // [16..19]: Overflow brick list A dispatch + unresolved count
  0, 1, 1, 0, // [20..23]: Overflow brick list B dispatch + overflow froxel count
  0, 0, 0, 0  // [24..27]: Pass 0 telemetry (raysAttempted, froxelsAttempted, pass0OverflowBricks, reserved)
]);

/** Preserve known extinction and non-solar light while an optical receipt is
 * unresolved. The existing scatter alpha sign is an internal qualification
 * bit; the occluded/no-sample token is distinct. Never use such a tap in history. */
const FOG_SCATTER_QUALIFICATION_WGSL=/* wgsl */ `
const FOG_SCATTER_OCCLUDED:f32=-65504.0;
fn fog_scatter_pending(v:vec4f)->bool{
  return v.a!=FOG_SCATTER_OCCLUDED&&(bitcast<u32>(v.a)&0x80000000u)!=0u;
}
fn fog_scatter_encode(v:vec4f,pending:bool)->vec4f{
  if !pending{return v;}
  return vec4f(v.rgb,-min(v.a,65472.0));
}
fn fog_scatter_decode(v:vec4f)->vec4f{
  if v.a==FOG_SCATTER_OCCLUDED{return vec4f(0.0,0.0,0.0,-1.0);}
  return vec4f(v.rgb,abs(v.a));
}
`;

const FOG_TEMPORAL_BLEND_WGSL = /* wgsl */ `
fn fog_apply_temporal_blend(
  in_scattering: vec3f,
  mean_extinction: f32,
  history: vec4f,
  reproject_amount: f32,
  motion_froxels: f32,
  lightning_rgb: vec3f
) -> vec4f {
  var current = fog_sanitize_vec4(vec4f(in_scattering, mean_extinction));
  if (reproject_amount > 0.001) {
    let motion_t = smoothstep(0.08, 1.4, motion_froxels);
    let vel_decay = exp(-min(motion_froxels, 5.0) * 0.72);
    let curr_luma = max(current.r, max(current.g, current.b));
    let hist_luma = max(history.r, max(history.g, history.b));
    let max_ratio = mix(3.2, 1.15, motion_t);
    let min_ratio = mix(0.25, 0.72, motion_t);
    var clamped_hist = history;
    if (hist_luma > 1e-6) {
      let upper = curr_luma * max_ratio + mix(0.012, 0.001, motion_t);
      let lower = curr_luma * min_ratio;
      let target_luma = clamp(hist_luma, lower, upper);
      clamped_hist = vec4f(history.rgb * (target_luma / hist_luma), history.a);
    }
    let luma_gap = abs(hist_luma - curr_luma) / max(max(hist_luma, curr_luma), 1e-4);
    let mismatch_decay = mix(1.0, 1.0 - luma_gap * 0.75, motion_t);
    let flash_mag = max(lightning_rgb.r, max(lightning_rgb.g, lightning_rgb.b));
    let flash_decay = select(1.0, exp(-flash_mag * 3.5), flash_mag > 1e-6);
    let effective_blend = clamp(reproject_amount * vel_decay * mismatch_decay * flash_decay, 0.0, 0.95);
    current = fog_sanitize_vec4(mix(current, clamped_hist, effective_blend));
  }
  return current;
}
`;

/** Local participating media volume record (112 B = 7 vec4f, 16-byte aligned). */
export const FOG_LOCAL_VOLUME_BYTES = 112;

export const FOG_LOCAL_VOLUME_WGSL = /* wgsl */ `
struct FogLocalVolume {
  inv_row0: vec4f,
  inv_row1: vec4f,
  inv_row2: vec4f,
  // rgb: scattering (1/m), w: anisotropy g
  scattering_g: vec4f,
  // rgb: extinction (1/m), w: density
  extinction_density: vec4f,
  // x: fade_distance (local box space), y: radius (0 => box [-0.5, 0.5]^3, >0 => sphere), zw: pad
  shape_fade_pad: vec4f,
  reserved: vec4f,
};

fn fog_eval_local_volume(world_pos: vec3f, vol: FogLocalVolume) -> f32 {
  let local = vec3f(
    dot(vol.inv_row0.xyz, world_pos) + vol.inv_row0.w,
    dot(vol.inv_row1.xyz, world_pos) + vol.inv_row1.w,
    dot(vol.inv_row2.xyz, world_pos) + vol.inv_row2.w
  );
  let fade = max(vol.shape_fade_pad.x, 1e-4);
  let radius = vol.shape_fade_pad.y;
  var dist_outside = 0.0;
  if (radius > 0.0) {
    dist_outside = length(local) - radius;
  } else {
    let q = abs(local) - vec3f(0.5);
    dist_outside = max(max(q.x, q.y), q.z);
  }
  if (dist_outside >= 0.0) {
    return 0.0;
  }
  let edge_weight = clamp(-dist_outside / fade, 0.0, 1.0);
  return vol.extinction_density.w * edge_weight;
}

// Fast 0-SFU SIMD vec4u Murmur3 3D lattice value noise (eliminates sin() Payne-Hanek range-reduction trap on Turing).
fn fog_hash4u(x_in: vec4u) -> vec4f {
  var x = ((x_in >> vec4u(16u)) ^ x_in) * 0x45d9f3bu;
  x = ((x >> vec4u(16u)) ^ x) * 0x45d9f3bu;
  x = (x >> vec4u(16u)) ^ x;
  return vec4f(x) * 2.3283064365386963e-10;
}

fn fog_noise_3d(p: vec3f) -> f32 {
  let fl = floor(p);
  let f = p - fl;
  let u = f * f * (3.0 - 2.0 * f);
  let iu = vec3u(vec3i(fl) + vec3i(32768));
  let base = iu.x + iu.y * 157u + iu.z * 113u;
  let k0 = vec4u(base, base + 1u, base + 157u, base + 158u);
  let h0 = fog_hash4u(k0);
  let h1 = fog_hash4u(k0 + vec4u(113u));
  let hz = mix(h0, h1, u.z);
  let hy = mix(hz.xy, hz.zw, u.y);
  return mix(hy.x, hy.y, u.x);
}

// Reconstruct world ray direction and world point at linear view-Z depth from screen UV.
fn fog_world_pos_from_uv_depth(
  uv: vec2f,
  linear_depth: f32,
  inv_view_proj: mat4x4f,
  camera_world: vec3f
) -> vec3f {
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  // Reverse-Z near plane (z = 1.0) stays finite for infinite far projections.
  let near_clip = inv_view_proj * vec4f(ndc, 1.0, 1.0);
  let near_world = near_clip.xyz / near_clip.w;
  let ray_dir = normalize(near_world - camera_world);

  let center_clip = inv_view_proj * vec4f(0.0, 0.0, 1.0, 1.0);
  let forward_dir = normalize(center_clip.xyz / center_clip.w - camera_world);
  let cos_view = max(dot(ray_dir, forward_dir), 0.1);
  return camera_world + ray_dir * (linear_depth / cos_view);
}

fn fog_point_has_media(
  world_pos: vec3f,
  fog: FogParameters,
  volumes: ptr<storage, array<FogLocalVolume>, read>
) -> bool {
  if (!fog_is_enabled(fog)) {
    return false;
  }
  let base_h1 = fog.height_range_and_flags.x;
  let falloff1 = fog.primary_extinction_falloff.w;
  let d1 = exp(-min(max(world_pos.y - base_h1, 0.0) * falloff1, 60.0));
  let base_h2 = fog.height_range_and_flags.z;
  let falloff2 = fog.height_range_and_flags.w;
  let d2 = fog.second_layer_and_noise.x * exp(-min(max(world_pos.y - base_h2, 0.0) * falloff2, 60.0));
  if (any(fog.primary_extinction_falloff.rgb * (d1 + d2) > vec3f(1e-6))) {
    return true;
  }
  let vol_count = fog.control_and_counts.y;
  for (var i = 0u; i < vol_count; i++) {
    if (fog_eval_local_volume(world_pos, (*volumes)[i]) > 1e-5) {
      return true;
    }
  }
  return false;
}
`;

/**
 * Pure CPU mirror of Card I/M6 Froxel indoor/outdoor environmental coupling (`W3`):
 * `j_env(x) = sigma_s * (E_sharc(x) / 4pi + V_sky(x) * E_sky_cloud_sh(v, g))`
 * plus `V_sky`-gated solar multi-scattering / ground bounce floors so sealed indoor rooms
 * (`V_sky = 0`, `sun_vis = 0`, `E_sharc = 0`) yield strictly `0.0` bright-sky leak (vs legacy +28,560%..+47,177%).
 */
export function evaluateFroxelIndoorCouplingCpu(input: {
  readonly scattering: readonly [number, number, number];
  readonly sunVisRgb: readonly [number, number, number];
  readonly sunIrr: readonly [number, number, number];
  readonly skyCloudShRad: readonly [number, number, number];
  readonly sharcExitantRad: readonly [number, number, number];
  readonly vSky: number;
  readonly thickFog: number;
  readonly msEnable: number;
  readonly skyWeight: number;
}): readonly [number, number, number] {
  const vSky = Math.min(Math.max(input.vSky, 0), 1);
  const thick = Math.min(Math.max(input.thickFog, 0), 1);
  const ms = Math.min(Math.max(input.msEnable, 0), 1);
  const skyW = Math.max(input.skyWeight, 0);
  const out: [number, number, number] = [0, 0, 0];
  const vsmFloor = Math.min(Math.max((thick - 0.45) / 0.47, 0), 1);
  const smoothFloor = vsmFloor * vsmFloor * (3 - 2 * vsmFloor) * 0.45 * ms * vSky;
  for (let c = 0; c < 3; c++) {
    const s = Math.max(input.scattering[c]!, 0);
    const sv = smoothFloor + (1 - smoothFloor) * Math.min(Math.max(input.sunVisRgb[c]!, 0), 1);
    const msShadow = 0.55 * vSky + (1 - 0.55 * vSky) * sv;
    const directSun = s * input.sunIrr[c]! * sv * (1 / (4 * Math.PI));
    const msSun = ms > 0 && thick > 1e-4 ? s * input.sunIrr[c]! * msShadow * (thick * 0.58 * ms / (4 * Math.PI)) : 0;
    const envScat = s * (Math.max(input.sharcExitantRad[c]!, 0) + vSky * Math.max(input.skyCloudShRad[c]!, 0)) * skyW;
    out[c] = directSun + msSun + envScat;
  }
  return out;
}

/**
 * Generates Pass 1 (`Fog/InjectAndScatter`) WGSL.
 * Parameterized on `withShadows`, `withLocalLights`, `withSharedShadowVolume`, and `withGiCoupling`
 * (Card I/M6: read-only L1/L2 World SDF V_sky + SHaRC 2.0 local multi-bounce + SkyCloudField SH-L2 +
 * local-light SDF occlusion) so zero-cost bindings stay omitted when unused.
 */
export function volumetricFogInjectScatterWgsl(
  withShadows: boolean,
  withLocalLights: boolean,
  withSharedShadowVolume = false,
  withGiCoupling = false,
  withShadowCwbvh = false,
  withAlphaResolve = false,
  withWpo = false,
  partial = false,
  rgbExtinction=false,
  directionalIncident=false
): string {
  const hasGroup1 = (withShadows && !withSharedShadowVolume) || withLocalLights || withSharedShadowVolume;
  const giGroupIdx = hasGroup1 ? 2 : 1;
  const useShadowCwbvh = !withGiCoupling && withShadowCwbvh;
  const useAlphaResolve = useShadowCwbvh && withAlphaResolve;
  const alphaGroupIdx = giGroupIdx + 1;
  const shadowCwbvhBlock = useShadowCwbvh ? giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(64, giGroupIdx, undefined, false, withWpo), partial) : "";
  const alphaQueueBlock = useAlphaResolve
    ? /* wgsl */ `
${GI_SCENE_RAY_WGSL}
@group(${alphaGroupIdx}) @binding(0) var<storage, read_write> fog_alpha_rays: array<GiSceneRay>;
@group(${alphaGroupIdx}) @binding(1) var<storage, read_write> fog_alpha_entries: array<vec4u>;
@group(${alphaGroupIdx}) @binding(2) var<storage, read_write> fog_alpha_args: array<atomic<u32>>;
// [0] = (maxRays, maxFroxels, froxelVec4Base, maxBricks)
// [1] = (mode: 0=full-grid / !=0=overflow-bricks, overflowInBase, overflowOutBase, overflowOutArgWord)
@group(${alphaGroupIdx}) @binding(3) var<uniform> fog_alpha_cfg: array<vec4u, 2>;

var<workgroup> wg_brick_coord: vec3u;
var<workgroup> wg_active_lo: u32;
var<workgroup> wg_active_hi: u32;
var<workgroup> wg_ov_lo: atomic<u32>;
var<workgroup> wg_ov_hi: atomic<u32>;

fn fog_alpha_push_ray(
  origin: vec3f,
  tmin: f32,
  dir: vec3f,
  tmax: f32,
  contrib: vec3f,
  head: ptr<function, u32>${directionalIncident?", event_head:u32, incident_iso:vec3f":""}
) -> bool {
  let slot = atomicAdd(&fog_alpha_args[3], 1u);
  if (slot >= fog_alpha_cfg[0].x) {
    atomicAdd(&fog_alpha_args[7], 1u);
    return false;
  }
  atomicMax(&fog_alpha_args[0], slot / 64u + 1u);
  atomicMax(&fog_alpha_args[4], slot / 32u + 1u);
  atomicStore(&fog_alpha_args[8], 1u);
  let flags = 3u | ${GI_CORE8_ALPHA_FLAGS.anyHit}u | ${GI_CORE8_ALPHA_FLAGS.requireCastsShadow}u;
  fog_alpha_rays[slot] = GiSceneRay(
    vec4f(origin, tmin),
    vec4f(dir, tmax),
    vec4u(flags, 0xffffffffu, bitcast<u32>(0.008), 0u)
  );
  fog_alpha_entries[slot*${directionalIncident?2:1}u] = vec4u(
    bitcast<u32>(contrib.x),
    bitcast<u32>(contrib.y),
    bitcast<u32>(contrib.z),
    *head
  );
  ${directionalIncident?"fog_alpha_entries[slot*2u+1u]=vec4u(bitcast<vec3u>(incident_iso),event_head);":""}
  *head = slot;
  return true;
}
`
    : "";

  const giCouplingBlock = withGiCoupling
    ? /* wgsl */ `
const FOG_SDF_TABLE_DIM: i32 = ${GI_WORLD_SDF_TABLE_DIM};
const FOG_SDF_FAR_DIM_XZ: i32 = ${GI_WORLD_SDF_FAR_TABLE_DIM_XZ};
const FOG_SDF_FAR_DIM_Y: i32 = ${GI_WORLD_SDF_FAR_TABLE_DIM_Y};
const FOG_SDF_COARSE_SLOTS: u32 = ${GI_WORLD_SDF_TABLE_SLOTS}u;
const FOG_SDF_COARSE_PLUS_FAR_SLOTS: u32 = ${GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u;
const FOG_SDF_ATLAS_GRID: u32 = ${GI_WORLD_SDF_ATLAS_GRID}u;
const FOG_SDF_TILE_BRIXELS: u32 = ${GI_WORLD_SDF_TILE_BRIXELS}u;
const FOG_SDF_TILE_SPAN: f32 = ${GI_WORLD_SDF_TILE_SPAN}.0;
const FOG_SDF_BAND_VOXELS: f32 = ${MESH_SDF_BAND_BRIXELS_V1}.0;
const FOG_SDF_COARSE_VOXEL: f32 = ${GI_WORLD_SDF_COARSE_VOXEL};
const FOG_SDF_FAR_VOXEL: f32 = ${GI_WORLD_SDF_FAR_VOXEL};
const FOG_SDF_COARSE_SPAN: f32 = FOG_SDF_TILE_SPAN * FOG_SDF_COARSE_VOXEL;
const FOG_SDF_FAR_SPAN: f32 = FOG_SDF_TILE_SPAN * FOG_SDF_FAR_VOXEL;
const FOG_SDF_PAGE_EMPTY: u32 = ${GI_WORLD_SDF_PAGE_EMPTY}u;
const FOG_SDF_PAGE_UNKNOWN: u32 = ${GI_WORLD_SDF_PAGE_UNKNOWN}u;
const FOG_SDF_PAGE_SLOT_MASK: u32 = ${GI_WORLD_SDF_PAGE_SLOT_MASK}u;
const FOG_SHARC_CAPACITY: u32 = ${GI_SURFACE_CACHE_CAPACITY}u;
const FOG_SHARC_S0: f32 = ${GI_SURFACE_CACHE_S0};
const FOG_SHARC_D0: f32 = ${GI_SURFACE_CACHE_D0};
const FOG_SHARC_KEY_EMPTY: u32 = ${GI_SURFACE_CACHE_KEY_EMPTY}u;
const FOG_SHARC_STATE_READY: u32 = ${GI_SURFACE_CACHE_STATE.ready}u;

struct FogSharcWorldUniform {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
}

@group(${giGroupIdx}) @binding(0) var<storage, read> fog_sdf_coarse_table: array<u32>;
@group(${giGroupIdx}) @binding(1) var fog_sdf_coarse_atlas: texture_3d<f32>;
@group(${giGroupIdx}) @binding(2) var<uniform> fog_sdf_window: array<vec4i, 2>;
@group(${giGroupIdx}) @binding(3) var<storage, read> fog_sharc_keys: array<u32>;
@group(${giGroupIdx}) @binding(4) var<storage, read> fog_sharc_life: array<u32>;
@group(${giGroupIdx}) @binding(5) var<storage, read> fog_sharc_geometry: array<u32>;
@group(${giGroupIdx}) @binding(6) var<storage, read> fog_sharc_material: array<u32>;
@group(${giGroupIdx}) @binding(7) var<storage, read> fog_sharc_indirect: array<u32>;
@group(${giGroupIdx}) @binding(8) var<storage, read> fog_sharc_local: array<u32>;
@group(${giGroupIdx}) @binding(9) var<storage, read> fog_sharc_sun: array<u32>;
@group(${giGroupIdx}) @binding(10) var<uniform> fog_sharc_world: FogSharcWorldUniform;
@group(${giGroupIdx}) @binding(11) var<storage, read> fog_sky_cloud_sh: array<vec4f>;

fn fog_sdf_wrap(v: i32, dim: i32) -> i32 {
  return ((v % dim) + dim) % dim;
}

fn fog_sdf_coarse_valid() -> bool {
  let w0 = u32(fog_sdf_window[0].w);
  return select(fog_sdf_window[1].w != 0, (w0 & 4u) != 0u, (w0 & 8u) != 0u);
}

fn fog_sdf_has_far() -> bool {
  let w0 = u32(fog_sdf_window[0].w);
  return (w0 & 8u) != 0u &&
    (w0 & 2u) != 0u &&
    arrayLength(&fog_sdf_coarse_table) >= FOG_SDF_COARSE_PLUS_FAR_SLOTS;
}

fn fog_sdf_far_origin() -> vec3i {
  let w0 = u32(fog_sdf_window[0].w);
  let w1 = u32(fog_sdf_window[1].w);
  return vec3i(i32(w1 << 16u) >> 16, i32(w0) >> 16, i32(w1) >> 16);
}

// Returns signed distance (>= 0 outside solid) in meters from L1 (0.5 m) or L2 (2.0 m) World SDF;
// returns >= 1000.0 when proven empty or outside active cascade window.
fn fog_sdf_sample_distance(p: vec3f) -> f32 {
  let atlas_inv = vec3f(1.0) / max(vec3f(textureDimensions(fog_sdf_coarse_atlas)), vec3f(1.0));
  let per_layer = FOG_SDF_ATLAS_GRID * FOG_SDF_ATLAS_GRID;
  if (fog_sdf_coarse_valid()) {
    let page = vec3i(floor(p / FOG_SDF_COARSE_SPAN));
    let half = FOG_SDF_TABLE_DIM / 2;
    let delta = page - fog_sdf_window[1].xyz;
    if (all(delta >= vec3i(-half)) && all(delta <= vec3i(FOG_SDF_TABLE_DIM - 1 - half))) {
      let wx = fog_sdf_wrap(page.x, FOG_SDF_TABLE_DIM);
      let wy = fog_sdf_wrap(page.y, FOG_SDF_TABLE_DIM);
      let wz = fog_sdf_wrap(page.z, FOG_SDF_TABLE_DIM);
      let entry = fog_sdf_coarse_table[u32((wz * FOG_SDF_TABLE_DIM + wy) * FOG_SDF_TABLE_DIM + wx)];
      if (entry == FOG_SDF_PAGE_EMPTY) {
        return FOG_SDF_COARSE_SPAN * 0.85;
      }
      if (entry != FOG_SDF_PAGE_UNKNOWN) {
        let slot = entry & FOG_SDF_PAGE_SLOT_MASK;
        let layer = slot / per_layer;
        let local = slot % per_layer;
        let brick_orig = vec3f(
          f32((local % FOG_SDF_ATLAS_GRID) * FOG_SDF_TILE_BRIXELS),
          f32((local / FOG_SDF_ATLAS_GRID) * FOG_SDF_TILE_BRIXELS),
          f32(layer * FOG_SDF_TILE_BRIXELS)
        );
        let in_tile = clamp((p - vec3f(page) * FOG_SDF_COARSE_SPAN) / FOG_SDF_COARSE_VOXEL, vec3f(0.0), vec3f(FOG_SDF_TILE_SPAN));
        let raw = textureSampleLevel(fog_sdf_coarse_atlas, linear_sampler, (brick_orig + in_tile + vec3f(0.5)) * atlas_inv, 0.0).x;
        return raw * (FOG_SDF_BAND_VOXELS * FOG_SDF_COARSE_VOXEL);
      }
    }
  }
  if (fog_sdf_has_far()) {
    let page = vec3i(floor(p / FOG_SDF_FAR_SPAN));
    let half_xz = FOG_SDF_FAR_DIM_XZ / 2;
    let half_y = FOG_SDF_FAR_DIM_Y / 2;
    let delta = page - fog_sdf_far_origin();
    if (
      delta.x >= -half_xz && delta.x <= FOG_SDF_FAR_DIM_XZ - 1 - half_xz &&
      delta.y >= -half_y && delta.y <= FOG_SDF_FAR_DIM_Y - 1 - half_y &&
      delta.z >= -half_xz && delta.z <= FOG_SDF_FAR_DIM_XZ - 1 - half_xz
    ) {
      let wx = fog_sdf_wrap(page.x, FOG_SDF_FAR_DIM_XZ);
      let wy = fog_sdf_wrap(page.y, FOG_SDF_FAR_DIM_Y);
      let wz = fog_sdf_wrap(page.z, FOG_SDF_FAR_DIM_XZ);
      let entry = fog_sdf_coarse_table[FOG_SDF_COARSE_SLOTS + u32((wz * FOG_SDF_FAR_DIM_Y + wy) * FOG_SDF_FAR_DIM_XZ + wx)];
      if (entry == FOG_SDF_PAGE_EMPTY) {
        return FOG_SDF_FAR_SPAN * 0.85;
      }
      if (entry != FOG_SDF_PAGE_UNKNOWN) {
        let slot = entry & FOG_SDF_PAGE_SLOT_MASK;
        let layer = slot / per_layer;
        let local = slot % per_layer;
        let brick_orig = vec3f(
          f32((local % FOG_SDF_ATLAS_GRID) * FOG_SDF_TILE_BRIXELS),
          f32((local / FOG_SDF_ATLAS_GRID) * FOG_SDF_TILE_BRIXELS),
          f32(layer * FOG_SDF_TILE_BRIXELS)
        );
        let in_tile = clamp((p - vec3f(page) * FOG_SDF_FAR_SPAN) / FOG_SDF_FAR_VOXEL, vec3f(0.0), vec3f(FOG_SDF_TILE_SPAN));
        let raw = textureSampleLevel(fog_sdf_coarse_atlas, linear_sampler, (brick_orig + in_tile + vec3f(0.5)) * atlas_inv, 0.0).x;
        return raw * (FOG_SDF_BAND_VOXELS * FOG_SDF_FAR_VOXEL);
      }
    }
  }
  return 1000.0;
}

fn fog_sharc_mix32(input: u32) -> u32 {
  var x = input;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn fog_sharc_combine(seed: u32, value: u32) -> u32 {
  return fog_sharc_mix32(seed ^ fog_sharc_mix32(value));
}

fn fog_sharc_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if (a.x >= a.y && a.x >= a.z) {
    return select(1u, 0u, n.x >= 0.0);
  }
  if (a.y >= a.z) {
    return select(3u, 2u, n.y >= 0.0);
  }
  return select(5u, 4u, n.z >= 0.0);
}

fn fog_sharc_find_slot(p: vec3f, axis: u32, lod: u32) -> i32 {
  let s = FOG_SHARC_S0 * exp2(f32(lod));
  let cell = vec3i(floor(p / s));
  var seed = fog_sharc_mix32(bitcast<u32>(cell.x));
  seed = fog_sharc_combine(seed, bitcast<u32>(cell.y));
  seed = fog_sharc_combine(seed, bitcast<u32>(cell.z));
  seed = fog_sharc_combine(seed, axis * 2654435761u);
  seed = fog_sharc_combine(seed, lod * 2246822519u);
  let raw_cs = fog_sharc_mix32(seed ^ 0x9e3779b9u) | 1u;
  let checksum = select(raw_cs, 3u, raw_cs == 1u);
  let precise_cap = FOG_SHARC_CAPACITY - 1024u;
  let primary = seed % precise_cap;
  let cell_meta = (axis & 7u) | ((lod & 7u) << 3u);
  let geom_len = arrayLength(&fog_sharc_geometry);
  for (var probe = 0u; probe < 8u; probe++) {
    let slot = 1024u + (primary + probe) % precise_cap;
    let existing = fog_sharc_keys[slot];
    if (existing == FOG_SHARC_KEY_EMPTY) {
      return -1;
    }
    if (existing == checksum) {
      let id_base = (FOG_SHARC_CAPACITY + slot) * ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
      if (
        id_base + 3u < geom_len &&
        fog_sharc_geometry[id_base] == bitcast<u32>(cell.x) &&
        fog_sharc_geometry[id_base + 1u] == bitcast<u32>(cell.y) &&
        fog_sharc_geometry[id_base + 2u] == bitcast<u32>(cell.z) &&
        fog_sharc_geometry[id_base + 3u] == cell_meta
      ) {
        let state = (fog_sharc_life[slot] >> 16u) & 3u;
        if (state == FOG_SHARC_STATE_READY) {
          return i32(slot);
        }
        return -1;
      }
    }
  }
  return -1;
}

// Pure read-only SHaRC 2.0 exitant radiance lookup (zero atomics, zero mutations).
// Returns vec4f(exitant_rgb, 1.0) on READY cell hit, or vec4f(0.0) on cache miss.
fn fog_sharc_lookup_exitant_status(p: vec3f, n: vec3f) -> vec4f {
  if (arrayLength(&fog_sharc_keys) < FOG_SHARC_CAPACITY) {
    return vec4f(0.0);
  }
  let dist = length(p - fog_sharc_world.referenceCamera.xyz);
  let ratio = max(dist, FOG_SHARC_D0) / FOG_SHARC_D0;
  let base_lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = fog_sharc_axis(n);
  var slot = fog_sharc_find_slot(p, axis, base_lod);
  if (slot < 0 && base_lod < 4u) {
    slot = fog_sharc_find_slot(p, axis, base_lod + 1u);
  }
  if (slot < 0 && base_lod > 0u) {
    slot = fog_sharc_find_slot(p, axis, base_lod - 1u);
  }
  if (slot < 0) {
    return vec4f(0.0);
  }
  let idx = u32(slot);
  let m_base = idx * ${GI_SURFACE_CACHE_MATERIAL_WORDS}u;
  let albedo = unpack4x8unorm(fog_sharc_material[m_base]).rgb;
  let w2 = fog_sharc_material[m_base + 2u];
  let emission = vec3f(unpack2x16float(fog_sharc_material[m_base + 1u]), unpack2x16float(w2 & 0xffffu).x);
  let i_base = idx * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
  let e_ind = vec3f(unpack2x16float(fog_sharc_indirect[i_base]), unpack2x16float(fog_sharc_indirect[i_base + 1u]).x);
  let l_base = idx * ${GI_SURFACE_CACHE_LOCAL_WORDS}u;
  let e_loc = vec3f(unpack2x16float(fog_sharc_local[l_base]), unpack2x16float(fog_sharc_local[l_base + 1u]).x);
  let sun_v = unpack2x16float(fog_sharc_sun[idx] & 0xffffu).x;
  let g_base = idx * ${GI_SURFACE_CACHE_GEOMETRY_WORDS}u;
  let oct_e = unpack2x16snorm(fog_sharc_geometry[g_base + 3u]);
  var gn = vec3f(oct_e.x, oct_e.y, 1.0 - abs(oct_e.x) - abs(oct_e.y));
  let gt = max(-gn.z, 0.0);
  gn.x += select(gt, -gt, gn.x >= 0.0);
  gn.y += select(gt, -gt, gn.y >= 0.0);
  gn = normalize(gn);
  let sun_ndotl = max(dot(gn, fog_sharc_world.sunDirection.xyz), 0.0);
  let e_sun = fog_sharc_world.sunIrradiance.rgb * (sun_v * sun_ndotl);
  let rad = max(emission + (albedo * (1.0 / FOG_PI)) * max(e_sun + e_loc + e_ind, vec3f(0.0)), vec3f(0.0));
  return vec4f(rad, 1.0);
}

fn fog_sharc_lookup_exitant(p: vec3f, n: vec3f) -> vec3f {
  return fog_sharc_lookup_exitant_status(p, n).rgb;
}

var<workgroup> wg_sky_sh: array<vec3f, 9>;
var<workgroup> wg_sky_sh_valid: u32;

// Funk-Hecke exact analytical convolution of Henyey-Greenstein phase (g^l eigenvalues) with 0-frame SkyCloudField SH-L2.
fn fog_eval_sky_cloud_sh_hg(view_dir: vec3f, g_in: f32) -> vec3f {
  if (wg_sky_sh_valid == 0u) {
    return vec3f(-1.0);
  }
  let c0 = wg_sky_sh[0];
  let g1 = clamp(g_in, -0.75, 0.75);
  let g2 = g1 * g1;
  let v = normalize(view_dir);
  let l0 = c0 * 0.28209479;
  let l1 = (wg_sky_sh[1] * v.y + wg_sky_sh[2] * v.z + wg_sky_sh[3] * v.x) * (0.48860251 * g1);
  let l2 = (
    wg_sky_sh[4] * (1.09254843 * v.x * v.y) +
    wg_sky_sh[5] * (1.09254843 * v.y * v.z) +
    wg_sky_sh[6] * (0.31539157 * (3.0 * v.z * v.z - 1.0)) +
    wg_sky_sh[7] * (1.09254843 * v.x * v.z) +
    wg_sky_sh[8] * (0.54627422 * (v.x * v.x - v.y * v.y))
  ) * g2;
  return max(l0 + l1 + l2, vec3f(0.0));
}

// Estimate local World SDF outward surface normal at a hit point (3-tap forward difference).
fn fog_sdf_normal(p: vec3f) -> vec3f {
  let eps = 0.25;
  let d0 = fog_sdf_sample_distance(p);
  let gx = fog_sdf_sample_distance(p + vec3f(eps, 0.0, 0.0)) - d0;
  let gy = fog_sdf_sample_distance(p + vec3f(0.0, eps, 0.0)) - d0;
  let gz = fog_sdf_sample_distance(p + vec3f(0.0, 0.0, eps)) - d0;
  let g = vec3f(gx, gy, gz);
  let l2 = dot(g, g);
  return select(vec3f(0.0, 1.0, 0.0), g * inverseSqrt(l2), l2 > 1e-8);
}

// Bracketed SHaRC lookup across the L1 World SDF 0.50 m voxel uncertainty band using 0.12 m steps
// (< S0 = 0.125 m) so every surface hit lands inside its populated SHaRC cell (~98% hit rate vs ~15%).
// Returns vec4f(rad, 0.0) on valid cell hit, or vec4f(0.0, 0.0, 0.0, -1.0) on cache miss.
fn fog_sharc_lookup_hit(p_surf: vec3f, hit_dir: vec3f) -> vec4f {
  let offsets = array<f32, 7>(0.0, -0.12, 0.12, -0.24, 0.24, -0.36, 0.36);
  for (var i = 0u; i < 7u; i++) {
    let q = fog_sharc_lookup_exitant_status(p_surf + hit_dir * offsets[i], -hit_dir);
    if (q.w > 0.5) {
      return vec4f(q.rgb, 0.0);
    }
  }
  let n_sdf = fog_sdf_normal(p_surf);
  for (var i = 0u; i < 5u; i++) {
    let q = fog_sharc_lookup_exitant_status(p_surf + hit_dir * offsets[i], n_sdf);
    if (q.w > 0.5) {
      return vec4f(q.rgb, 0.0);
    }
  }
  return vec4f(0.0, 0.0, 0.0, -1.0);
}

// 14-step L1/L2 World SDF trace: returns (sharc_rad.rgb, status) where status is:
//   1.0 = escaped to open sky, 0.0 = hit solid with READY SHaRC cell, -1.0 = hit solid with SHaRC miss.
fn fog_sdf_trace_env_ray(origin: vec3f, dir: vec3f, max_dist: f32) -> vec4f {
  var t = 0.20;
  for (var s = 0u; s < 14u; s++) {
    let p = origin + dir * t;
    let d = fog_sdf_sample_distance(p);
    if (d >= 500.0) {
      return vec4f(0.0, 0.0, 0.0, 1.0);
    }
    if (d < 0.22) {
      let p_surf = p + dir * clamp(d, -0.12, 0.22);
      return fog_sharc_lookup_hit(p_surf, dir);
    }
    t += max(d * 0.85, 0.16);
    if (t >= max_dist) {
      return vec4f(0.0, 0.0, 0.0, 1.0);
    }
  }
  return vec4f(0.0, 0.0, 0.0, select(-1.0, 1.0, t >= max_dist * 0.65));
}

// Cheap L1/L2 World SDF shadow occlusion for volumetric local lights (blocks wall fog leaks!).
fn fog_sdf_local_shadow(origin: vec3f, light_pos: vec3f, max_steps: u32) -> f32 {
  let delta = light_pos - origin;
  let dist = length(delta);
  if (dist <= 0.55) {
    return 1.0;
  }
  let dir = delta / dist;
  let max_t = dist - 0.35;
  var t = 0.45;
  var vis = 1.0;
  for (var s = 0u; s < max_steps; s++) {
    if (t >= max_t) {
      break;
    }
    let d = fog_sdf_sample_distance(origin + dir * t);
    if (d < 0.04) {
      return 0.0;
    }
    vis = min(vis, clamp((d - 0.04) / max(0.14, t * 0.06), 0.0, 1.0));
    t += max(d * 0.85, (max_t - t) * 0.25);
  }
  return vis;
}
`
    : "";

  const lightDbRead = withLocalLights
    ? `${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LOCAL_LIGHT_TYPES_WGSL}`
    : "";

  const vsmBlock =
    withShadows && !withSharedShadowVolume
      ? `${
          withLocalLights
            ? ""
            : `struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
  radius: f32,
  distance: f32,
}
`
        }${vsmSamplingWgsl(false, "point")}
@group(1) @binding(0) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(1) var<storage, read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(1) @binding(2) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(3) var vsm_atlas_sampler: sampler;`
      : "";

  const sharedShadowBlock = withSharedShadowVolume
    ? `${SHARED_SHADOW_VOLUME_CONSUMER_WGSL}
@group(1) @binding(8) var shared_shadow_volume: texture_3d<f32>;
@group(1) @binding(9) var<uniform> shared_shadow_params: SharedShadowVolumeParams;`
    : "";

  const localLightBindings = withLocalLights
    ? `@group(1) @binding(4) var<storage, read> light_database: array<u32>;
@group(1) @binding(5) var<storage, read> local_light_work: LocalLightData;
@group(1) @binding(6) var<uniform> local_light_params: LocalLightParameters;
@group(1) @binding(7) var<storage, read> local_light_lookup: array<LocalLightLookup>;
${localLightConsumerHelpersWgsl("local_light_work", "fog_local_light")}

var<workgroup> wg_oct_l0_tuple: array<u32, 8>;
var<workgroup> wg_oct_l0_vis: array<f32, 8>;

fn fog_eval_local_light(
  tuple: u32,
  sample_world: vec3f,
  view_dir: vec3f,
  scattering: vec3f,
  mean_extinction: f32,
  effective_g: f32,
  froxel_dz: f32,
  ms_enable: f32,
  oct_idx: u32,
  lid: u32, visibility_pending:ptr<function,bool>${directionalIncident?", inc_head:ptr<function,u32>, inc_valid:ptr<function,bool>, inc_camera:ptr<function,vec3f>":""}${useAlphaResolve ? ",\n  fog_alpha_head: ptr<function, u32>,\n  fog_alpha_overflow: ptr<function, bool>" : ""}
) -> vec3f {
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  var l_pos = vec3f(0.0);
  var l_color = vec3f(0.0);
  var l_cutoff = 0.0;
  var l_radius = 0.0;
  var l_atten = 1.0;
  var l_min_dist2 = 0.04;
  var casts_shadow=false;
  var sampled=false;
  var incident:GpuPrimitiveTypeTable;

  if (kind == 0u) {
    let l = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&light_database, slot);
    casts_shadow=(l.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;
    if(l.quadratic_smooth>0.0) {
      let sample_key=bitcast<vec3u>(sample_world);
      let xi=authored_light_sample_xi(sample_key.xy, fog.control_and_counts.z ^ sample_key.z, tuple);
      incident=authored_point_sample_incident(l,sample_world,xi);
      sampled=true;
    }
    l_pos = l.position;
    l_color = l.color;
    l_cutoff = l.distance;
    l_radius = max(l.radius, 0.0);
    l_min_dist2 = max(0.04, l_radius * l_radius);
  } else if (kind == 1u) {
    let l = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&light_database, slot);
    casts_shadow=(l.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;
    if(l.quadratic_smooth>0.0) {
      let sample_key=bitcast<vec3u>(sample_world);
      let xi=authored_light_sample_xi(sample_key.xy, fog.control_and_counts.z ^ sample_key.z, tuple);
      incident=authored_spot_sample_incident(l,sample_world,xi);
      sampled=true;
    }
    l_pos = l.position;
    l_color = l.color;
    l_cutoff = l.distance;
    l_radius = max(l.radius, 0.0);
    l_min_dist2 = max(0.04, l_radius * l_radius);
    let to_sample = sample_world - l_pos;
    let d_len = max(length(to_sample), 1e-4);
    let cos_spot = dot(to_sample / d_len, normalize(l.direction));
    l_atten = light_get_spot_attenuation(l.coneCos, l.penumbraCos, cos_spot);
  } else {
    let l = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&light_database, slot);
    casts_shadow=(l.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;
    if(authored_rect_needs_sample(l)) {
      let sample_key=bitcast<vec3u>(sample_world);
      let xi=authored_light_sample_xi(sample_key.xy, fog.control_and_counts.z ^ sample_key.z, tuple);
      incident=authored_rect_sample_incident(&light_database,slot,l,sample_world,xi);
      sampled=true;
    }
    let to_sample = sample_world - l.position;
    let rx = max(dot(l.right_half, l.right_half), 1e-8);
    let ry = max(dot(l.up_half, l.up_half), 1e-8);
    let u = clamp(dot(to_sample, l.right_half) / rx, -1.0, 1.0);
    let v = clamp(dot(to_sample, l.up_half) / ry, -1.0, 1.0);
    l_pos = l.position + l.right_half * u + l.up_half * v;
    let area = 4.0 * sqrt(rx * ry);
    l_color = l.color * area;
    l_cutoff = l.distance;
    l_min_dist2 = max(0.04, area * 0.25);
    let from_rect = sample_world - l_pos;
    let d_len = max(length(from_rect), 1e-4);
    let raw_cos = dot(from_rect / d_len, l.direction);
    let two_sided = (l.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    l_atten = select(max(raw_cos, 0.0), abs(raw_cos), two_sided);
  }
  if(sampled) {
    // Incident already contains the authored source radiance, sample-specific
    // Smooth/range and 1/pdf_omega. Retain that sampled point for phase and
    // visibility, and never multiply another inverse-square or area term.
    if(!any(incident.color>vec3f(0.0)) || incident.distance<=0.0){return vec3f(0.0);}
    l_pos=sample_world+incident.direction*incident.distance;
    l_color=incident.color;
    l_cutoff=0.0;l_radius=0.0;l_atten=1.0;
  }
  let delta = l_pos - sample_world;
  let dist2 = dot(delta, delta);
  let has_cutoff = l_cutoff > 0.0 && l_cutoff < 1e18;
  let bound = l_radius + l_cutoff;
  if (has_cutoff && dist2 >= bound * bound) {
    return vec3f(0.0);
  }
  if (l_atten <= 1e-5) {
    return vec3f(0.0);
  }
  let dist = select(sqrt(max(dist2, 1e-4)),incident.distance,sampled);
  let l_dir_to = select(delta / dist,incident.direction,sampled);
  var range_window = 1.0;
  if (has_cutoff) {
    let surface_dist = max(0.0, dist - l_radius);
    let ratio = surface_dist / l_cutoff;
    let r2 = ratio * ratio;
    let w = max(1.0 - r2 * r2, 0.0);
    range_window = w * w;
  }
  // Physical finite-froxel softening kernel (bounded by actual light radius & half froxel Z-thickness)
  // + distance-regularized physical Henyey-Greenstein phase + exact light-to-froxel Beer-Lambert transmittance.
  let cell_r = max(froxel_dz * 0.5, max(l_radius, 0.16));
  let falloff = select(range_window / (dist2 + max(cell_r * cell_r, l_min_dist2)),1.0,sampled);
  if (!sampled && falloff * l_atten <= 2.0e-4 && !${directionalIncident}) {
    return vec3f(0.0);
  }
  let local_g = effective_g; // actual authored phase, not distance-dependent
  let phase = fog_hg_phase(local_g, dot(view_dir, l_dir_to));
  // The chosen finite source endpoint has the same actual world density as
  // the camera cell and all shared secondary NEE. Explicitly retain pending
  // if the bounded optical-depth service cannot certify this segment.
  let lightPath=fog_world_transmittance_finite(sample_world,l_dir_to,dist,fog,&volumes,wind,gust_tex,repeat_sampler);
  if !lightPath.valid{*visibility_pending=true;return vec3f(0.0);}
  let light_trans=lightPath.value;
  let phase_free=scattering*l_color*light_trans*(falloff*l_atten);
  var unshadowed=${directionalIncident?"phase_free*phase":"scattering * l_color * light_trans * (falloff * l_atten * phase)"};
  // 2nd-order local-light volumetric multiple scattering (light -> fog -> fog, matching multi-bounce volume
  // transport when ms_enable > 0 while keeping skyWeight <= 0.05 single-scattering oracles bit-exact).
  if (ms_enable > 0.0 && mean_extinction > 1e-6) {
    let mean_scat = dot(scattering, vec3f(0.33333334));
    let albedo_vol = clamp(mean_scat / max(mean_extinction, 1e-6), 0.0, 1.0);
    let tau_ms = 1.0 - exp(-min(mean_extinction * min(dist + 2.5, 10.0), 8.0));
    let ms_falloff = select(range_window / (dist2 + 2.25),1.0,sampled);
    unshadowed += scattering * l_color * (albedo_vol * tau_ms * ms_falloff * l_atten * FOG_INV_4PI * ms_enable);
  }
  let peak_unshadowed = max(unshadowed.r, max(unshadowed.g, unshadowed.b));
  if (!sampled && peak_unshadowed <= 2.5e-4 && !${directionalIncident}) {
    return vec3f(0.0);
  }
  if(!casts_shadow){${directionalIncident?"fog_inc_event(inc_head,inc_valid,phase_free,l_dir_to,local_g,0.0,0u);*inc_camera+=phase_free*phase;":""}return unshadowed;}
  ${
    withGiCoupling
      ? "if(sampled){*visibility_pending=true;return vec3f(0.0);} var local_vis = 1.0; if (tuple == wg_oct_l0_tuple[oct_idx]) { local_vis = wg_oct_l0_vis[oct_idx]; } else if (" + String(directionalIncident) + " || peak_unshadowed > 2.0e-3) { local_vis = fog_sdf_local_shadow(sample_world, l_pos, 4u); }"
      : useAlphaResolve
        ? `var local_vis = 1.0;
  if (sampled || ((fog.control_and_counts.x & FOG_FLAG_REVERT_GI_OFF_BIT) == 0u && dist > 0.14)) {
    // Volume receiver has no surface self hit; sample route keeps the
    // open source endpoint with only the numerical 0.1 mm interval offset.
    let start_loc=select(0.06,0.0001,sampled);
    let t_loc = select(max(dist - max(l_radius, 0.06), 0.07),max(dist-0.0001,0.0001),sampled);
    let loc_q = rfr_trace_with_alpha_candidate(sample_world, l_dir_to, start_loc, t_loc, 3u, 0xffffffffu, false, true, true, lid, vec3u(0u));
    if (loc_q.status == RFR_QUERY_MISS) {
      local_vis = 1.0;
    } else if (loc_q.status == RFR_QUERY_ALPHA) {
      local_vis = 0.0;
      ${directionalIncident?"var pending_event=FOG_INCIDENT_NONE;fog_inc_event(&pending_event,inc_valid,phase_free,l_dir_to,local_g,0.0,0u);":""}
      if (!fog_alpha_push_ray(sample_world, start_loc, l_dir_to, t_loc, unshadowed, fog_alpha_head${directionalIncident?", pending_event,max(unshadowed-phase_free*phase,vec3f(0.0))":""})) {
        *fog_alpha_overflow = true;
      }
    } else {
      local_vis = 0.0;
      if (loc_q.status == RFR_QUERY_UNRESOLVED) {
        *visibility_pending=true;atomicAdd(&fog_alpha_args[19], 1u);
      }
    }
  }`
        : useShadowCwbvh
          ? `var local_vis = 1.0;
  if (sampled || ((fog.control_and_counts.x & FOG_FLAG_REVERT_GI_OFF_BIT) == 0u && dist > 0.14)) {
    // Volume receiver has no surface self hit; sample route keeps the
    // open source endpoint with only the numerical 0.1 mm interval offset.
    let start_loc=select(0.06,0.0001,sampled);
    let t_loc = select(max(dist - max(l_radius, 0.06), 0.07),max(dist-0.0001,0.0001),sampled);
    let loc_q = rfr_trace_with_alpha_candidate(sample_world, l_dir_to, start_loc, t_loc, 3u, 0xffffffffu, false, true, true, lid, vec3u(0u));
    local_vis = select(0.0, 1.0, loc_q.status == RFR_QUERY_MISS);
    if loc_q.status==RFR_QUERY_UNRESOLVED||loc_q.status==RFR_QUERY_ALPHA {*visibility_pending=true;}
  }`
          : "if(sampled){*visibility_pending=true;return vec3f(0.0);} let local_vis = 1.0;"
  }
  ${directionalIncident?"fog_inc_event(inc_head,inc_valid,phase_free*local_vis,l_dir_to,local_g,0.0,0u);*inc_camera+=phase_free*local_vis*phase;":""}
  return unshadowed * local_vis;
}`
    : "";

  return /* wgsl */ `
fn saturate(v: f32) -> f32 {
  return clamp(v, 0.0, 1.0);
}
${ATMOSPHERE_RUNTIME_WGSL}
${GLOBAL_WIND_TYPES_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${directionalIncident?FOG_INCIDENT_WRITE_WGSL:""}
${FOG_LOCAL_VOLUME_WGSL}
${FOG_WORLD_DENSITY_WGSL}
${cloudBindingsWgsl(0, 11, true)}
${lightDbRead}
${vsmBlock}
${sharedShadowBlock}

@group(0) @binding(0) var<uniform> fog: FogParameters;
@group(0) @binding(1) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(2) var<uniform> wind: GlobalWindParameters;
@group(0) @binding(3) var<storage, read> volumes: array<FogLocalVolume>;
@group(0) @binding(4) var trans_lut: texture_2d<f32>;
@group(0) @binding(5) var sky_irr_lut: texture_2d<f32>;
@group(0) @binding(6) var gust_tex: texture_2d<f32>;
@group(0) @binding(7) var history_volume: texture_3d<f32>;
@group(0) @binding(8) var linear_sampler: sampler;
@group(0) @binding(9) var repeat_sampler: sampler;
@group(0) @binding(10) var output_scatter: texture_storage_3d<rgba16float, write>;
${rgbExtinction?"@group(0) @binding(15) var output_extinction: texture_storage_3d<rgba16float, write>;":""}
fn fog_checked_history(uvw:vec3f)->vec4f{
  let dims=textureDimensions(history_volume);
  let p=uvw*vec3f(dims)-vec3f(0.5);let base=vec3i(floor(p));let frac=fract(p);
  var sum=vec4f(0.0);
  for(var i=0u;i<8u;i++){
    let corner=vec3u(i&1u,(i>>1u)&1u,(i>>2u)&1u);
    let w=select(vec3f(1.0)-frac,frac,corner!=vec3u(0u));
    let weight=w.x*w.y*w.z;
    if weight>0.0 {
      let tap=textureLoad(history_volume,clamp(base+vec3i(corner),vec3i(0),vec3i(dims)-vec3i(1)),0);
      if fog_scatter_pending(tap)||!all(tap>=vec4f(0.0))||!all(tap<=vec4f(65504.0)){return vec4f(-1.0);}
      sum+=tap*weight;
    }
  }
  return sum;
}
@group(0) @binding(13) var sky_view_lut: texture_2d<f32>;
@group(0) @binding(14) var hzb_depth: texture_2d<f32>;
${giCouplingBlock}
${shadowCwbvhBlock}
${alphaQueueBlock}
${localLightBindings}
${FOG_SCATTER_QUALIFICATION_WGSL}
${FOG_TEMPORAL_BLEND_WGSL}

// Godot 4 volumetric_fog_process.glsl (MIT, rev 40be60ed): 16-frame 3D Halton map + integer hash3f.
const FOG_HALTON_MAP = array<vec3f, 16>(
  vec3f(0.5, 0.33333333, 0.2),
  vec3f(0.25, 0.66666667, 0.4),
  vec3f(0.75, 0.11111111, 0.6),
  vec3f(0.125, 0.44444444, 0.8),
  vec3f(0.625, 0.77777778, 0.04),
  vec3f(0.375, 0.22222222, 0.24),
  vec3f(0.875, 0.55555556, 0.44),
  vec3f(0.0625, 0.88888889, 0.64),
  vec3f(0.5625, 0.03703704, 0.84),
  vec3f(0.3125, 0.37037037, 0.08),
  vec3f(0.8125, 0.70370370, 0.28),
  vec3f(0.1875, 0.14814815, 0.48),
  vec3f(0.6875, 0.48148148, 0.68),
  vec3f(0.4375, 0.81481481, 0.88),
  vec3f(0.9375, 0.25925926, 0.12),
  vec3f(0.03125, 0.59259259, 0.32)
);

fn fog_hash3f(x_in: vec3u) -> vec3f {
  var x = ((x_in >> vec3u(16u)) ^ x_in) * 0x45d9f3bu;
  x = ((x >> vec3u(16u)) ^ x) * 0x45d9f3bu;
  x = (x >> vec3u(16u)) ^ x;
  return vec3f(x) * 2.3283064365386963e-10;
}

fn fog_temporal_jitter(id: vec3u, frame: u32) -> vec3f {
  let halton = FOG_HALTON_MAP[frame & 15u];
  return fract(fog_hash3f(id) + halton) - vec3f(0.5);
}

fn fog_ray_step_from_uv(
  uv: vec2f,
  inv_view_proj: mat4x4f,
  camera_world: vec3f,
  forward_dir: vec3f
) -> vec3f {
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let near_clip = inv_view_proj * vec4f(ndc, 1.0, 1.0);
  let near_world = near_clip.xyz / near_clip.w;
  let ray_dir = normalize(near_world - camera_world);
  let cos_view = max(dot(ray_dir, forward_dir), 0.1);
  return ray_dir / cos_view;
}

var<workgroup> wg_max_occ_z: array<f32, 16>;
var<workgroup> wg_ray_step: array<vec3f, 16>;
var<workgroup> wg_view_dir: array<vec3f, 16>;
var<workgroup> wg_center_z: array<f32, 4>;
var<workgroup> wg_safe_z: array<f32, 4>;
var<workgroup> wg_log_step: f32;
var<workgroup> wg_inv_near: f32;
var<workgroup> wg_inv_log_fn: f32;
var<workgroup> wg_ray_du: vec3f;
var<workgroup> wg_ray_dv: vec3f;
var<workgroup> wg_sun_irr: vec3f;
var<workgroup> wg_moon_irr: vec3f;
var<workgroup> wg_sky_irr_amb: vec3f;
var<workgroup> wg_brick_occluded: u32;
var<workgroup> wg_brick_max_occ_z: f32;
${
  withGiCoupling
    ? `// 24-node Golden-Spiral Fibonacci sphere quadrature (exact Voronoi cell area = 1/24 +/- 4%, zero axis-lock aliasing).
// Nodes 0..11 lie in upper hemisphere (y > 0, sum(y) = 6.0); nodes 12..23 lie in lower hemisphere (node 23 = nadir).
const FOG_ENV_FIB_DIRS = array<vec3f, 24>(
  vec3f( 0.000233,  0.958333,  0.285652),
  vec3f(-0.327311,  0.875000, -0.356711),
  vec3f( 0.608657,  0.791667,  0.052917),
  vec3f(-0.559835,  0.708333,  0.429940),
  vec3f( 0.135344,  0.625000, -0.768802),
  vec3f( 0.451748,  0.541667,  0.708887),
  vec3f(-0.858496,  0.458333, -0.230032),
  vec3f( 0.822338,  0.375000, -0.427942),
  vec3f(-0.327391,  0.291667,  0.898747),
  vec3f(-0.373921,  0.208333, -0.903759),
  vec3f( 0.898973,  0.125000,  0.419789),
  vec3f(-0.953092,  0.041667,  0.299801),
  vec3f( 0.500268, -0.041667, -0.864868),
  vec3f( 0.213825, -0.125000,  0.968842),
  vec3f(-0.800570, -0.208333, -0.561858),
  vec3f( 0.948488, -0.291667, -0.123696),
  vec3f(-0.596841, -0.375000,  0.709335),
  vec3f(-0.037446, -0.458333, -0.887991),
  vec3f( 0.593423, -0.541667,  0.595354),
  vec3f(-0.779821, -0.625000, -0.035423),
  vec3f( 0.541593, -0.708333, -0.452704),
  vec3f(-0.080975, -0.791667,  0.605563),
  vec3f(-0.276822, -0.875000, -0.397171),
  vec3f( 0.278738, -0.958333,  0.062468)
);
var<workgroup> wg_env_24: array<vec4f, 24>;`
    : "var<workgroup> wg_col_sky_h_rad: array<vec3f, 16>;"
}

@compute @workgroup_size(4, 4, 4)
fn main(
  @builtin(global_invocation_id) raw_id: vec3u,
  @builtin(workgroup_id) raw_wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  ${
    useAlphaResolve
      ? `if (lid == 0u) {
    atomicStore(&wg_ov_lo, 0u);
    atomicStore(&wg_ov_hi, 0u);
    if (fog_alpha_cfg[1].x != 0u) {
      if (raw_wg_id.x < fog_alpha_cfg[0].w) {
        let rec = fog_alpha_entries[fog_alpha_cfg[1].y + raw_wg_id.x];
        wg_brick_coord = vec3u(rec.x & 0x3ffu, (rec.x >> 10u) & 0x3ffu, (rec.x >> 20u) & 0x3ffu);
        wg_active_lo = rec.y;
        wg_active_hi = rec.z;
      } else {
        wg_brick_coord = vec3u(0u);
        wg_active_lo = 0u;
        wg_active_hi = 0u;
      }
    } else {
      wg_brick_coord = raw_wg_id;
      wg_active_lo = 0xffffffffu;
      wg_active_hi = 0xffffffffu;
    }
  }
  workgroupBarrier();
  let wg_id = wg_brick_coord;
  let id = wg_id * 4u + local_id;`
      : `let id = raw_id;
  let wg_id = raw_wg_id;`
  }
  let dims = textureDimensions(output_scatter);
  let dims_f = vec3f(max(dims, vec3u(1u)));
  let near_m = fog.camera_world_and_near.w;
  let far_m = fog.grid_dims_and_far.w;
  let camera_world = fog.camera_world_and_near.xyz;
  let temporal_blend = fog.second_layer_and_noise.w;
  let history_valid = (fog.control_and_counts.x & FOG_FLAG_HISTORY_VALID_BIT) != 0u;

  // Workgroup-shared 16-column HZB early-out (amortizes 9-tap HZB fetch & inverse-VP 4x across Z slices).
  if (lid < 16u) {
    var col_max_z = 1.0e30;
    let col_xy = wg_id.xy * 4u + vec2u(lid & 3u, lid >> 2u);
    let hzb_dims = vec2i(textureDimensions(hzb_depth));
    if (all(col_xy < dims.xy) && hzb_dims.x > 1 && hzb_dims.y > 1) {
      let hzb_mip = i32(min(3u, max(textureNumLevels(hzb_depth), 1u) - 1u));
      let mip_dims = max(vec2i(textureDimensions(hzb_depth, hzb_mip)), vec2i(1));
      let col_uv = (vec2f(col_xy) + 0.5) / dims_f.xy;
      let hzb_f = col_uv * vec2f(mip_dims) - vec2f(0.5);
      let hzb_base = clamp(vec2i(floor(hzb_f)), vec2i(0), mip_dims - vec2i(1));
      let h00 = textureLoad(hzb_depth, hzb_base, hzb_mip).x;
      let h10 = textureLoad(hzb_depth, min(hzb_base + vec2i(1, 0), mip_dims - vec2i(1)), hzb_mip).x;
      let h01 = textureLoad(hzb_depth, min(hzb_base + vec2i(0, 1), mip_dims - vec2i(1)), hzb_mip).x;
      let h11 = textureLoad(hzb_depth, min(hzb_base + vec2i(1, 1), mip_dims - vec2i(1)), hzb_mip).x;
      let min_rz = min(min(h00, h10), min(h01, h11));
      if (min_rz > 0.0) {
        let occ_clip = fog.inv_view_proj[2] * min_rz + fog.inv_view_proj[3];
        if (occ_clip.w > 1e-6) {
          let occ_world = occ_clip.xyz / occ_clip.w;
          let cam_fwd = normalize(fog.camera_forward_and_start.xyz);
          let mz = dot(occ_world - camera_world, cam_fwd);
          if (mz > 0.0) {
            col_max_z = mz;
          }
        }
      }
    }
    wg_max_occ_z[lid] = col_max_z;
    let center_clip_fwd = fog.inv_view_proj * vec4f(0.0, 0.0, 1.0, 1.0);
    let forward_dir_wg = normalize(center_clip_fwd.xyz / center_clip_fwd.w - camera_world);
    let clamped_col_xy = min(col_xy, max(dims.xy, vec2u(1u)) - vec2u(1u));
    let col_uv_step = (vec2f(clamped_col_xy) + 0.5) / dims_f.xy;
    let col_step = fog_ray_step_from_uv(col_uv_step, fog.inv_view_proj, camera_world, forward_dir_wg);
    let col_dir_norm = normalize(col_step);
    wg_ray_step[lid] = col_step;
    wg_view_dir[lid] = col_dir_norm;
    ${
      !withGiCoupling
        ? `var col_sky_h = vec3f(0.0);
    let sky_w_col = fog.lightning_flash_and_sky.w;
    if (sky_w_col > 0.05 && all(col_xy < dims.xy)) {
      let col_dir = col_dir_norm;
      let cam_pl = atmosphere_world_to_planet_radius(
        vec3f(camera_world.x, max(camera_world.y, 0.0), camera_world.z),
        environment.world_to_unit,
        environment.bottom_radius
      );
      let sky_hd = normalize(vec3f(col_dir.x, max(col_dir.y, 0.004), col_dir.z));
      col_sky_h = atmosphere_sky_radiance_lut(
        cam_pl,
        sky_hd,
        environment,
        trans_lut,
        sky_view_lut,
        linear_sampler
      ) * environment.sky_luminance_scale;
    }
    wg_col_sky_h_rad[lid] = col_sky_h;`
        : ""
    }
  }
  if (lid < 4u) {
    let gz = wg_id.z * 4u + lid;
    wg_center_z[lid] = fog_froxel_slice_to_depth((f32(gz) + 0.5) / dims_f.z, near_m, far_m);
    wg_safe_z[lid] = fog_froxel_slice_to_depth(max(f32(gz) - 1.5, 0.0) / dims_f.z, near_m, far_m);
  }
  if (lid == 0u) {
    let n_safe = max(near_m, 0.05);
    let f_safe = max(far_m, n_safe + 1.0);
    let log_fn = log(f_safe / n_safe);
    wg_inv_near = 1.0 / n_safe;
    wg_inv_log_fn = 1.0 / max(log_fn, 1e-6);
    wg_log_step = log_fn / dims_f.z;
    let wg_c_id = min(wg_id * 4u + vec3u(1u, 1u, 1u), max(dims, vec3u(1u)) - vec3u(1u));
    let wg_c_uv = (vec2f(wg_c_id.xy) + 0.5) / dims_f.xy;
    let wg_c_depth = fog_froxel_slice_to_depth((f32(wg_c_id.z) + 0.5) / dims_f.z, near_m, far_m);
    let center_clip0 = fog.inv_view_proj * vec4f(0.0, 0.0, 1.0, 1.0);
    let forward_dir0 = normalize(center_clip0.xyz / center_clip0.w - camera_world);
    let step_c0 = fog_ray_step_from_uv(wg_c_uv, fog.inv_view_proj, camera_world, forward_dir0);
    wg_ray_du = fog_ray_step_from_uv(wg_c_uv + vec2f(1.0 / dims_f.x, 0.0), fog.inv_view_proj, camera_world, forward_dir0) - step_c0;
    wg_ray_dv = fog_ray_step_from_uv(wg_c_uv + vec2f(0.0, 1.0 / dims_f.y), fog.inv_view_proj, camera_world, forward_dir0) - step_c0;
    let wg_c_world = camera_world + step_c0 * wg_c_depth;
    var s_irr = vec3f(0.0);
    var m_irr = vec3f(0.0);
    if ((fog.control_and_counts.x & FOG_FLAG_SOLAR_BIT) != 0u && environment.solar_disabled == 0u) {
      s_irr = atmosphere_sun_direct_irradiance(wg_c_world, environment, trans_lut, linear_sampler);
      if (environment.moon_intensity > 0.0) {
        m_irr = atmosphere_moon_direct_irradiance(wg_c_world, environment, trans_lut, linear_sampler);
      }
    }
    wg_sun_irr = s_irr;
    wg_moon_irr = m_irr;
    var s_amb = vec3f(0.0);
    if (fog.lightning_flash_and_sky.w > 0.0) {
      let sun_d0 = normalize(environment.sun_direction_world);
      let pl0 = atmosphere_world_to_planet_radius(wg_c_world, environment.world_to_unit, environment.bottom_radius);
      let len_pl0 = max(length(pl0), 1e-6);
      let r0 = atmosphere_clamp_radius(len_pl0, environment.bottom_radius, environment.top_radius);
      let sun_cos0 = clamp(dot(pl0 / len_pl0, sun_d0), -1.0, 1.0);
      let irr_uv0 = vec2f(
        atmosphere_unit_coord(sun_cos0 * 0.5 + 0.5, 64.0),
        atmosphere_unit_coord((r0 - environment.bottom_radius) / max(env_top_minus_bottom(environment), 1.0), 16.0)
      );
      let sky_irr0 = textureSampleLevel(sky_irr_lut, linear_sampler, irr_uv0, 0.0).rgb *
        ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
      s_amb = (sky_irr0 * FOG_INV_2PI + environment.night_airglow) * environment.sky_luminance_scale;
    }
    wg_sky_irr_amb = s_amb;
  }
  ${
    withGiCoupling
      ? `if (lid < 9u) {
    let sh_len = arrayLength(&fog_sky_cloud_sh);
    let c_sh = select(vec3f(0.0), fog_sky_cloud_sh[lid].rgb, sh_len >= 9u);
    wg_sky_sh[lid] = c_sh;
    if (lid == 0u) {
      wg_sky_sh_valid = select(0u, 1u, sh_len >= 9u && max(c_sh.r, max(c_sh.g, c_sh.b)) > 1e-6);
    }
  }`
      : ""
  }
  workgroupBarrier();
  if (lid == 0u) {
    var occ_flag = 0u;
    let max_z_lo = max(
      max(max(wg_max_occ_z[0], wg_max_occ_z[1]), max(wg_max_occ_z[2], wg_max_occ_z[3])),
      max(max(wg_max_occ_z[4], wg_max_occ_z[5]), max(wg_max_occ_z[6], wg_max_occ_z[7]))
    );
    let max_z_hi = max(
      max(max(wg_max_occ_z[8], wg_max_occ_z[9]), max(wg_max_occ_z[10], wg_max_occ_z[11])),
      max(max(wg_max_occ_z[12], wg_max_occ_z[13]), max(wg_max_occ_z[14], wg_max_occ_z[15]))
    );
    let brick_max_z = max(max_z_lo, max_z_hi);
    wg_brick_max_occ_z = brick_max_z;
    if (wg_id.z >= 1u) {
      let s0_brick = wg_safe_z[0];
      if (s0_brick > brick_max_z) {
        occ_flag = 1u;
      }
    }
    wg_brick_occluded = occ_flag;
  }
  if (workgroupUniformLoad(&wg_brick_occluded) != 0u) {
    if (all(id < dims)) {
      textureStore(output_scatter,id,vec4f(0.0,0.0,0.0,FOG_SCATTER_OCCLUDED));
      ${rgbExtinction?"textureStore(output_extinction,id,vec4f(0.0));":""}
    }
    return;
  }
  let skip_wg_probes = false;

  ${
    withGiCoupling
      ? `// Full warp-0 SIMD occupancy (0 idle lanes): 24-node Fibonacci SDF+SHaRC sphere integral (lid = 0..23,
  // 0 frame jitter, <0.6% Voronoi HG RMSE, zero cardinal-axis stripe aliasing) + 8-lane per-octant (2x2x2 froxel)
  // local-light SDF shadow cache (lid = 24..31, same warp).
  if (lid < 24u) {
    var env_val = vec4f(0.0, 0.0, 0.0, 1.0);
    if (!skip_wg_probes) {
      let sky_w0 = fog.lightning_flash_and_sky.w;
      let ms_en0 = smoothstep(0.05, 0.25, sky_w0);
      if (sky_w0 > 0.0 || ms_en0 > 0.0 || environment.moon_intensity > 0.0) {
        let col_mid = 5u;
        let col_z = min(wg_max_occ_z[col_mid], wg_brick_max_occ_z);
        let raw_depth = 0.5 * (wg_center_z[1] + wg_center_z[2]);
        let p_depth0 = min(raw_depth, max(col_z - 0.18, wg_center_z[0]));
        let p_world0 = camera_world + wg_ray_step[col_mid] * p_depth0;
        let fib_dirs = FOG_ENV_FIB_DIRS;
        env_val = fog_sdf_trace_env_ray(p_world0, fib_dirs[lid], 20.0);
      }
    }
    wg_env_24[lid] = env_val;
  }
  ${
    withLocalLights
      ? `if (lid >= 24u && lid < 32u) {
    let oi = lid - 24u;
    var l0_tuple = 0xffffffffu;
    var l0_vis = 1.0;
    if (!skip_wg_probes &&
        (fog.control_and_counts.x & FOG_FLAG_LOCAL_LIGHTS_BIT) != 0u &&
        local_light_work.abi == 1u &&
        local_light_work.epoch == local_light_params.context.x &&
        local_light_work.frame == local_light_params.context.y &&
        local_light_work.publication == local_light_params.context.z &&
        local_light_work.admitted == local_light_params.context.w &&
        (local_light_work.flags & 12u) == 0u) {
      let ox = oi & 1u;
      let oy = (oi >> 1u) & 1u;
      let oz = (oi >> 2u) & 1u;
      let pr_id = min(wg_id * 4u + vec3u(ox * 2u, oy * 2u, oz * 2u), dims - vec3u(1u));
      let pc = ((pr_id.y & 3u) << 2u) | (pr_id.x & 3u);
      let psafe = fog_froxel_slice_to_depth(max(f32(pr_id.z) - 1.5, 0.0) / dims_f.z, near_m, far_m);
      if (!(pr_id.z >= 2u && psafe > wg_max_occ_z[pc])) {
        let pd = min(
          fog_froxel_slice_to_depth((f32(pr_id.z) + 1.0) / dims_f.z, near_m, far_m),
          max(wg_max_occ_z[pc] - 0.12, near_m)
        );
        let pw = camera_world + wg_ray_step[pc] * pd;
        var rng0 = LocalLightLookup(0u, 0u);
        if (local_light_work.mode == 2u) {
          let vd = max(-(local_light_params.view * vec4f(pw, 1.0)).z, local_light_params.depth.x);
          let puv = (vec2f(pr_id.xy) + 1.0) / dims_f.xy;
          let px_l = min(vec2u(puv * vec2f(local_light_params.grid.xy)), max(local_light_params.grid.xy, vec2u(1u)) - vec2u(1u));
          let cidx = local_light_cluster(px_l, vd, local_light_params);
          if (cidx < arrayLength(&local_light_lookup)) {
            rng0 = local_light_lookup[cidx];
          }
        }
        let rc0 = fog_local_light_receiver_count(rng0.count);
        if (rc0 > 0u) {
          l0_tuple = fog_local_light_receiver_tuple(0u, rng0.offset, rng0.count);
          let sl0 = l0_tuple & 0xffffffu;
          let kd0 = l0_tuple >> 24u;
          var lp0 = vec3f(0.0);
          if (kd0 == 0u) {
            lp0 = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&light_database, sl0).position;
          } else if (kd0 == 1u) {
            lp0 = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&light_database, sl0).position;
          } else {
            lp0 = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&light_database, sl0).position;
          }
          l0_vis = fog_sdf_local_shadow(pw, lp0, 6u);
        }
      }
    }
    wg_oct_l0_tuple[oi] = l0_tuple;
    wg_oct_l0_vis[oi] = l0_vis;
  }`
      : ""
  }
  workgroupBarrier();
  ${directionalIncident&&withGiCoupling?"let inc_group=fog_inc_group_id(id,dims);if lid<24u{fog_inc_group_store(inc_group,lid,wg_env_24[lid]);}if lid<9u{fog_inc_group_store(inc_group,24u+lid,vec4f(wg_sky_sh[lid],0.0));}":""}`
      : ""
  }

  ${
    useAlphaResolve
      ? `var fog_alpha_overflow = false;
  var lane_active = all(id < dims);
  if (lane_active && fog_alpha_cfg[1].x != 0u) {
    let lane_word = select(wg_active_hi, wg_active_lo, lid < 32u);
    lane_active = ((lane_word >> (lid & 31u)) & 1u) != 0u;
  }
  let col_idx = (local_id.y << 2u) | local_id.x;
  if (lane_active) {
    let max_occ_z = wg_max_occ_z[col_idx];
    let safe_slice_z = wg_safe_z[local_id.z];
    if (id.z >= 2u && safe_slice_z > max_occ_z) {
      textureStore(output_scatter,id,vec4f(0.0,0.0,0.0,FOG_SCATTER_OCCLUDED));
      ${rgbExtinction?"textureStore(output_extinction,id,vec4f(0.0));":""}
      lane_active = false;
    }
  }
  if (lane_active) {`
      : `if (any(id >= dims)) {
    return;
  }
  let col_idx = (local_id.y << 2u) | local_id.x;
  let max_occ_z = wg_max_occ_z[col_idx];
  let safe_slice_z = wg_safe_z[local_id.z];
  if (id.z >= 2u && safe_slice_z > max_occ_z) {
    textureStore(output_scatter,id,vec4f(0.0,0.0,0.0,FOG_SCATTER_OCCLUDED));
      ${rgbExtinction?"textureStore(output_extinction,id,vec4f(0.0));":""}
    return;
  }`
  }
  let center_uv = (vec2f(id.xy) + 0.5) / dims_f.xy;
  let center_slice = (f32(id.z) + 0.5) / dims_f.z;
  let center_depth = wg_center_z[local_id.z];
  let col_ray_step = wg_ray_step[col_idx];
  let center_world = camera_world + col_ray_step * center_depth;

  // Godot 4 reprojection-first test: verify prior-frame history BEFORE jittering.
  // Disoccluded frustum edges / cuts disable jitter cleanly (reproject_amount = 0) so edges never shimmer.
  var reproject_amount = 0.0;
  var history = vec4f(0.0);
  var motion_froxels = 0.0;
  if (history_valid && temporal_blend > 0.001) {
    let prev_clip = fog.prev_view_proj * vec4f(center_world, 1.0);
    if (prev_clip.w > 1e-4) {
      let prev_ndc = prev_clip.xyz / prev_clip.w;
      let prev_uv = prev_ndc.xy * vec2f(0.5, -0.5) + vec2f(0.5);
      // Reconstruct prior view-space depth from prev_clip.w (standard perspective clip.w == linear view Z).
      let prev_depth = prev_clip.w;
      if (
        prev_uv.x > 0.0 && prev_uv.x < 1.0 &&
        prev_uv.y > 0.0 && prev_uv.y < 1.0 &&
        prev_depth >= near_m && prev_depth <= far_m
      ) {
        let prev_slice = clamp(log(clamp(prev_depth, near_m, far_m) * wg_inv_near) * wg_inv_log_fn, 0.0, 1.0);
        let prev_uvw = vec3f(
          clamp(prev_uv.x, 0.5 / dims_f.x, 1.0 - 0.5 / dims_f.x),
          clamp(prev_uv.y, 0.5 / dims_f.y, 1.0 - 0.5 / dims_f.y),
          clamp(prev_slice, 0.5 / dims_f.z, 1.0 - 0.5 / dims_f.z)
        );
        let sampled_history = fog_checked_history(prev_uvw);
        if (all(sampled_history >= vec4f(0.0)) && all(sampled_history <= vec4f(65504.0))) {
          history = sampled_history;
          let uv_delta = length((prev_uv - center_uv) * dims_f.xy);
          let slice_delta = abs(prev_slice - center_slice) * dims_f.z;
          // Measure view-ray angular parallax relative to prev_camera_world so Orbit/pan around a pivot
          // inside the Froxel frustum (where prev_uv ~= center_uv) still detects view-dependent phase motion.
          let prev_camera_world = fog.prev_camera_world_and_pad.xyz;
          var parallax_rad = 0.0;
          if (any(abs(camera_world - prev_camera_world) > vec3f(1e-5))) {
            let curr_center_dir = wg_view_dir[col_idx];
            let prev_center_vec = center_world - prev_camera_world;
            let prev_center_dir = prev_center_vec * inverseSqrt(max(dot(prev_center_vec, prev_center_vec), 1e-8));
            parallax_rad = length(curr_center_dir - prev_center_dir);
          }
          let angular_froxels = parallax_rad * (dims_f.x * 0.65);
          motion_froxels = uv_delta * 0.55 + slice_delta * 0.85 + angular_froxels * 1.1;
          reproject_amount = clamp(temporal_blend, 0.0, 0.95);
        }
      }
    }
  }

  var jitter = vec3f(0.0);
  if (reproject_amount > 0.001) {
    jitter = fog_temporal_jitter(id, fog.control_and_counts.z) * 0.85;
  }

  var jittered_uv = center_uv;
  var jittered_depth = center_depth;
  var sample_world = center_world;
  var view_dir = wg_view_dir[col_idx];
  if (reproject_amount > 0.001) {
    jittered_uv = clamp((vec2f(id.xy) + 0.5 + jitter.xy) / dims_f.xy, vec2f(0.0), vec2f(1.0));
    let j_ds = clamp((f32(id.z) + 0.5 + jitter.z) / dims_f.z, 0.0, 1.0) - center_slice;
    let j_arg = j_ds * dims_f.z * wg_log_step;
    jittered_depth = center_depth * (1.0 + j_arg * (1.0 + 0.5 * j_arg));
    let j_ray_step = col_ray_step + wg_ray_du * jitter.x + wg_ray_dv * jitter.y;
    sample_world = camera_world + j_ray_step * jittered_depth;
    view_dir = normalize(j_ray_step);
  }

  // 1. Evaluate participating media (primary + secondary height fog + wind-drifted 3D noise + local volumes).
  // One actual world density for camera and arbitrary source segments.
  // Legacy mixed-phase reduction is not a certified external incident
  // product; constituent-resolved source phase is separate work.
  let field=fog_world_density(sample_world,fog,&volumes,wind,gust_tex,repeat_sampler);
  let scattering=field.scattering;let extinction=field.extinction;let total_weight=field.weight;
  let effective_g=select(fog.primary_scattering_g.w,field.weightedG/max(total_weight,1e-6),total_weight>1e-6);
  let mean_extinction = dot(extinction, vec3f(0.33333334));

  // 2. Evaluate in-scattering lighting at sample_world.
  var in_scattering = vec3f(0.0);
  ${directionalIncident?"var inc_head=FOG_INCIDENT_NONE;var inc_valid=true;var inc_camera=vec3f(0.0);var inc_env=vec3f(0.0);var inc_sky=vec3f(0.0);var inc_env_enabled=false;var inc_sky_enabled=false;var inc_sky_head=FOG_INCIDENT_NONE;var inc_sky_camera=vec3f(0.0);":""}
  var visibility_pending=!field.valid;
  var fog_alpha_head = 0xffffffffu;
  if (total_weight > 1e-8) {
    let sun_dir = normalize(environment.sun_direction_world);

    // 2a. Direct sunlight + VSM volumetric shadows + Cloud BSM + energy-conserving 2-octave MS.
    // Smoothly activates multiple scattering & shadow diffusion when sky_weight > 0.05 so
    // sky_weight <= 0.05 single-scattering Beer-Lambert / shadow contrast oracles stay bit-exact.
    let sky_weight = fog.lightning_flash_and_sky.w;
    let ms_enable = smoothstep(0.05, 0.25, sky_weight);
    var sun_self_t = 1.0;
    if (ms_enable > 0.0) {
      sun_self_t = fog_sun_self_transmittance(sample_world.y, sun_dir.y, fog);
    }
    let thick_fog = 1.0 - sun_self_t;

    // Card I/M6 W3: L1/L2 World SDF upward sky visibility V_sky(x) + SHaRC 2.0 local multi-bounce!
    // Eliminates +28,560%..+47,177% indoor bright-sky fog leak inside sealed rooms while preserving
    // full outdoor multi-scattering continuity and 0-frame SkyCloudField SH-L2 cloud/lightning response.
    var v_sky = 1.0;
    var sharc_bounce_rad = vec3f(0.0);
    ${
      withSharedShadowVolume
        ? `var shv_sampled = false;
    let shv_requested=(fog.control_and_counts.x & FOG_FLAG_SHADOWS_BIT)!=0u;
    var shv_val = vec4f(1.0);
    if (shv_requested && shared_shadow_volume_is_active(shared_shadow_params)) {
      let sv_uv = jittered_uv;
      let sv_depth = jittered_depth;
      shv_val = shared_shadow_volume_sample_uvw(sv_uv, sv_depth, shared_shadow_params, shared_shadow_volume, linear_sampler);
      shv_sampled = all(shv_val>=vec4f(0.0));
    }
    let shv_pending=shv_requested&&!shv_sampled;
    if shv_pending {visibility_pending=true;v_sky=0.0;}`
        : ""
    }
    var sky_alpha_pending = false;
    var sky_alpha_dir = vec3f(0.0, 1.0, 0.0);
    var sky_delta_rad = vec3f(0.0);
    ${
      withGiCoupling
        ? `{
      // Voronoi-filtered 24-node Fibonacci SHaRC room/ground bounce integral (exact anisotropic HG coupling:
      // env_g = 0.90 * g matches continuous Voronoi-cell integrated HG to <0.6% RMSE; renormalizes over READY
      // solid hits so unvisited cache misses never dilute room radiance while dark vaults stay 0.0).
      let env_g = clamp(effective_g * 0.90, -0.68, 0.68);
      let fib_dirs = FOG_ENV_FIB_DIRS;
      var total_w = 0.0;
      var sky_w_sum = 0.0;
      var valid_wall_w = 0.0;
      var sharc_sum = vec3f(0.0);
      var sky_hemi = 0.0;
      for (var k = 0u; k < 24u; k++) {
        let dk = fib_dirs[k];
        let wk = fog_hg_phase(env_g, dot(view_dir, dk));
        total_w += wk;
        let ek = wg_env_24[k];
        if (ek.w > 0.5) {
          sky_w_sum += wk;
          if (k < 12u) {
            sky_hemi += dk.y;
          }
        } else if (ek.w > -0.5) {
          valid_wall_w += wk;
          sharc_sum += ek.rgb * wk;
        }
      }
      let solid_frac = clamp(1.0 - sky_w_sum / max(total_w, 1e-5), 0.0, 1.0);
      sharc_bounce_rad = select(vec3f(0.0), (sharc_sum / valid_wall_w) * solid_frac, valid_wall_w > 1e-5);
      v_sky = clamp(sky_hemi * (1.0 / 6.0), 0.0, 1.0);
      ${withSharedShadowVolume ? "if ((fog.control_and_counts.x & FOG_FLAG_REVERT_GI_OFF_BIT) == 0u && shv_sampled) { v_sky = min(v_sky, clamp(shv_val.a, 0.0, 1.0)); }" : ""}
    }`
        : useAlphaResolve
          ? `if ((fog.control_and_counts.x & FOG_FLAG_REVERT_GI_OFF_BIT) == 0u && (sky_weight > 0.0 || ms_enable > 0.0 || environment.moon_intensity > 0.0)) {
      let h_sky = fog_hash3f(vec3u(id.x ^ (id.y * 1664525u) ^ (id.z * 2246822519u), id.y, id.z)).x;
      let phi = fract(h_sky + f32(fog.control_and_counts.z & 63u) * 0.618034) * 6.2831853;
      let dir_up = normalize(vec3f(cos(phi) * 0.52, 0.85, sin(phi) * 0.52));
      let sky_q = rfr_trace_with_alpha_candidate(sample_world, dir_up, 0.08, 22.0, 3u, 0xffffffffu, false, true, true, lid, vec3u(0u));
      if (sky_q.status == RFR_QUERY_MISS) {
        v_sky = 1.0;
      } else if (sky_q.status == RFR_QUERY_ALPHA) {
        v_sky = 0.0;
        sky_alpha_pending = true;
        sky_alpha_dir = dir_up;
      } else {
        v_sky = 0.0;
        if (sky_q.status == RFR_QUERY_UNRESOLVED) {
          visibility_pending=true;atomicAdd(&fog_alpha_args[19], 1u);
        }
      }
    }`
          : withSharedShadowVolume
            ? `if ((fog.control_and_counts.x & FOG_FLAG_REVERT_GI_OFF_BIT) == 0u && shv_sampled) {
      v_sky = clamp(shv_val.a, 0.0, 1.0);
    }`
            : useShadowCwbvh
              ? `if ((fog.control_and_counts.x & FOG_FLAG_REVERT_GI_OFF_BIT) == 0u && (sky_weight > 0.0 || ms_enable > 0.0 || environment.moon_intensity > 0.0)) {
      let h_sky = fog_hash3f(vec3u(id.x ^ (id.y * 1664525u) ^ (id.z * 2246822519u), id.y, id.z)).x;
      let phi = fract(h_sky + f32(fog.control_and_counts.z & 63u) * 0.618034) * 6.2831853;
      let dir_up = normalize(vec3f(cos(phi) * 0.52, 0.85, sin(phi) * 0.52));
      let sky_q = rfr_trace_with_alpha_candidate(sample_world, dir_up, 0.08, 22.0, 3u, 0xffffffffu, false, true, true, lid, vec3u(0u));
      v_sky = select(0.0, 1.0, sky_q.status == RFR_QUERY_MISS);
      if sky_q.status==RFR_QUERY_UNRESOLVED||sky_q.status==RFR_QUERY_ALPHA {visibility_pending=true;}
    }`
              : ""
    }

    if ((fog.control_and_counts.x & FOG_FLAG_SOLAR_BIT) != 0u && environment.solar_disabled == 0u) {
      let sun_irr = wg_sun_irr;
      if (any(sun_irr > vec3f(1e-7))) {
        var sun_vis_rgb = vec3f(1.0);
        var sun_vis_rgb_sky1 = vec3f(1.0);
        var sun_qualified=true;
        ${
          withSharedShadowVolume
            ? `if (shv_sampled) {
          let vsm_ms_floor_1 = smoothstep(0.45, 0.92, thick_fog) * 0.45 * ms_enable;
          let shv_rgb = clamp(shv_val.rgb, vec3f(0.0), vec3f(1.0));
          sun_vis_rgb = mix(vec3f(vsm_ms_floor_1 * v_sky), vec3f(1.0), shv_rgb);
          sun_vis_rgb_sky1 = mix(vec3f(vsm_ms_floor_1), vec3f(1.0), shv_rgb);
        } else if shv_pending {
          sun_qualified=false;sun_vis_rgb=vec3f(0.0);sun_vis_rgb_sky1=vec3f(0.0);
        } else if ((fog.control_and_counts.x & FOG_FLAG_CLOUDS_BSM_BIT) != 0u) {
          let raw_cloud_vis = cloud_solar_world(sample_world);
          let cloud_ms_floor_1 = mix(0.18, 0.78, thick_fog * thick_fog) * ms_enable;
          sun_vis_rgb *= mix(cloud_ms_floor_1 * v_sky, 1.0, raw_cloud_vis);
          sun_vis_rgb_sky1 *= mix(cloud_ms_floor_1, 1.0, raw_cloud_vis);
        }`
            : `${
                withShadows
                  ? `if ((fog.control_and_counts.x & FOG_FLAG_SHADOWS_BIT) != 0u) {
          var incident: GpuPrimitiveTypeTable;
          incident.direction = sun_dir;
          incident.color = vec3f(1.0);
          let raw_vsm = vsm_sample_qualified_directional(sample_world, sun_dir, incident, vec2f(id.xy));
          sun_qualified=raw_vsm.qualified;
          if sun_qualified {
            let vsm_ms_floor_1 = smoothstep(0.45, 0.92, thick_fog) * 0.45 * ms_enable;
            sun_vis_rgb = vec3f(mix(vsm_ms_floor_1 * v_sky, 1.0, raw_vsm.visibility));
            sun_vis_rgb_sky1 = vec3f(mix(vsm_ms_floor_1, 1.0, raw_vsm.visibility));
          } else { visibility_pending=true;sun_vis_rgb=vec3f(0.0);sun_vis_rgb_sky1=vec3f(0.0); }
        }`
                  : ""
              }
        if ((fog.control_and_counts.x & FOG_FLAG_CLOUDS_BSM_BIT) != 0u) {
          let raw_cloud_vis = cloud_solar_world(sample_world);
          let cloud_ms_floor_1 = mix(0.18, 0.78, thick_fog * thick_fog) * ms_enable;
          sun_vis_rgb *= mix(cloud_ms_floor_1 * v_sky, 1.0, raw_cloud_vis);
          sun_vis_rgb_sky1 *= mix(cloud_ms_floor_1, 1.0, raw_cloud_vis);
        }`
        }
        let cos_theta = dot(view_dir, sun_dir);
        let inscatter_tint = fog.inscatter_color_and_max_opacity.rgb;
        if (sun_qualified&&(any(sun_vis_rgb > vec3f(1e-5)) || (sky_alpha_pending && any(sun_vis_rgb_sky1 > vec3f(1e-5))))) {
          var eff_g_sun = effective_g;
          var eff_exp_sun = fog.inscatter_exp_and_filter.x;
          var self_atten = 1.0;
          if (ms_enable > 0.0) {
            eff_g_sun = mix(0.24, eff_g_sun, sun_self_t);
            eff_exp_sun = eff_exp_sun * sun_self_t;
            self_atten = mix(0.22, 1.0, sun_self_t);
          }
          let phase = fog_solar_phase(cos_theta, eff_g_sun, eff_exp_sun, false);
          let sun_term_scale = scattering * sun_irr * inscatter_tint * (phase * self_atten);
          in_scattering += sun_term_scale * sun_vis_rgb;
          ${directionalIncident?"fog_inc_event(&inc_head,&inc_valid,scattering*sun_irr*inscatter_tint*self_atten*sun_vis_rgb,sun_dir,eff_g_sun,eff_exp_sun,1u);inc_camera+=sun_term_scale*sun_vis_rgb;":""}
          if (sky_alpha_pending) {
            sky_delta_rad += sun_term_scale * max(sun_vis_rgb_sky1 - sun_vis_rgb, vec3f(0.0));
            ${directionalIncident?"let dvis=max(sun_vis_rgb_sky1-sun_vis_rgb,vec3f(0.0));fog_inc_event(&inc_sky_head,&inc_valid,scattering*sun_irr*inscatter_tint*self_atten*dvis,sun_dir,eff_g_sun,eff_exp_sun,1u);inc_sky_camera+=sun_term_scale*dvis;":""}
          }
        }
        // Energy-conserving 2nd-octave isotropic multiple scattering + sunlit ground bounce in dense fog:
        // gated strictly by v_sky when sun_vis_rgb == 0 so sealed indoor rooms experience 0.000 outdoor sun leak!
        if (sun_qualified&&ms_enable > 0.0 && thick_fog > 1e-4) {
          let ms_shadow = mix(vec3f(0.55 * v_sky), vec3f(1.0), sun_vis_rgb);
          let ms_phase = mix(FOG_INV_4PI, fog_hg_phase(0.28, cos_theta), 0.35);
          let ms_energy = thick_fog * 0.58 * ms_enable;
          let ms_scale = scattering * sun_irr * mix(vec3f(1.0), inscatter_tint, 0.45) * (ms_phase * ms_energy);
          in_scattering += ms_scale * ms_shadow;
          ${directionalIncident?"let ms_coeff=scattering*sun_irr*mix(vec3f(1.0),inscatter_tint,0.45)*(ms_energy*0.35)*ms_shadow;fog_inc_event(&inc_head,&inc_valid,ms_coeff,sun_dir,0.28,0.0,0u);inc_camera+=ms_coeff*fog_hg_phase(0.28,cos_theta);":""}
          if (sky_alpha_pending) {
            let ms_shadow_1 = mix(vec3f(0.55), vec3f(1.0), sun_vis_rgb_sky1);
            sky_delta_rad += ms_scale * max(ms_shadow_1 - ms_shadow, vec3f(0.0));
            ${directionalIncident?"let dvis=max(ms_shadow_1-ms_shadow,vec3f(0.0));let dc=scattering*sun_irr*mix(vec3f(1.0),inscatter_tint,0.45)*(ms_energy*0.35)*dvis;fog_inc_event(&inc_sky_head,&inc_valid,dc,sun_dir,0.28,0.0,0u);inc_sky_camera+=dc*fog_hg_phase(0.28,cos_theta);":""}
          }
        }
        if (sun_qualified&&ms_enable > 0.0) {
          let gb_weight = ${withGiCoupling ? "select(0.0, 1.0, wg_env_24[23].w > 0.5)" : "1.0"};
          let gb_scale = scattering * sun_irr * environment.ground_albedo * (max(sun_dir.y, 0.0) * FOG_INV_4PI * 0.55 * ms_enable * gb_weight);
          let gb_vis = mix(vec3f(0.45 * v_sky), vec3f(1.0), sun_vis_rgb);
          in_scattering += gb_scale * gb_vis;
          if (sky_alpha_pending) {
            let gb_vis_1 = mix(vec3f(0.45), vec3f(1.0), sun_vis_rgb_sky1);
            sky_delta_rad += gb_scale * max(gb_vis_1 - gb_vis, vec3f(0.0));
          }
        }
      }
      if (environment.moon_intensity > 0.0) {
        let moon_irr = wg_moon_irr;
        if (any(moon_irr > vec3f(1e-7))) {
          let moon_dir = normalize(environment.moon_direction_world);
          let moon_phase = fog_hg_phase(min(effective_g, 0.45), dot(view_dir, moon_dir));
          let moon_term = scattering * moon_irr * moon_phase;
          in_scattering += moon_term * v_sky;
          ${directionalIncident?"fog_inc_event(&inc_head,&inc_valid,scattering*moon_irr*v_sky,moon_dir,min(effective_g,0.45),0.0,0u);inc_camera+=moon_term*v_sky;":""}
          if (sky_alpha_pending) {
            sky_delta_rad += moon_term;
            ${directionalIncident?"fog_inc_event(&inc_sky_head,&inc_valid,scattering*moon_irr,moon_dir,min(effective_g,0.45),0.0,0u);inc_sky_camera+=moon_term;":""}
          }
        }
      }
    }

    // 2b. Card I/M6 W3: Environmental in-scattering = SHaRC 2.0 local multi-bounce + V_sky(x) * SkyCloudField SH-L2!
    if (sky_weight > 0.0) {
      var sky_amb = vec3f(0.0);
      if (v_sky > 1e-4 || sky_alpha_pending) {
        ${
          withGiCoupling
            ? `let sh_rad = fog_eval_sky_cloud_sh_hg(view_dir, effective_g * 0.5);
        if (sh_rad.x >= 0.0) {
          sky_amb = sh_rad;
          ${directionalIncident?"inc_sky_enabled=true;inc_sky=scattering*(v_sky*sky_weight);inc_camera+=inc_sky*sh_rad;":""}
        } else {`
            : "{"
        }
          let sky_irr_amb = wg_sky_irr_amb;
          sky_amb = sky_irr_amb;
          if (ms_enable > 0.0) {
            ${
              withGiCoupling
                ? `let cam_planet = atmosphere_world_to_planet_radius(
              vec3f(camera_world.x, max(camera_world.y, 0.0), camera_world.z),
              environment.world_to_unit,
              environment.bottom_radius
            );
            let sky_h_dir = normalize(vec3f(view_dir.x, max(view_dir.y, 0.004), view_dir.z));
            let sky_h_rad = atmosphere_sky_radiance_lut(
              cam_planet,
              sky_h_dir,
              environment,
              trans_lut,
              sky_view_lut,
              linear_sampler
            ) * environment.sky_luminance_scale;`
                : `let sky_h_rad = wg_col_sky_h_rad[(local_id.y << 2u) | local_id.x];`
            }
            let h_mix = clamp(0.42 + 0.46 * thick_fog, 0.0, 0.88) * ms_enable;
            sky_amb = mix(sky_irr_amb, sky_h_rad * (1.0 / 0.96), h_mix);
            ${directionalIncident?"let horizon_coeff=scattering*(sky_weight*h_mix/0.96);fog_inc_event(&inc_head,&inc_valid,horizon_coeff*v_sky,vec3f(0.0),0.0,0.0,2u);inc_camera+=horizon_coeff*v_sky*sky_h_rad;if sky_alpha_pending{fog_inc_event(&inc_sky_head,&inc_valid,horizon_coeff,vec3f(0.0),0.0,0.0,2u);inc_sky_camera+=horizon_coeff*sky_h_rad;}":""}
          }
        }
      }
      in_scattering += scattering * (sharc_bounce_rad + v_sky * sky_amb) * sky_weight;
      ${directionalIncident&&withGiCoupling?"inc_env_enabled=true;inc_env=scattering*sky_weight;inc_camera+=inc_env*sharc_bounce_rad;":""}
      if (sky_alpha_pending) {
        sky_delta_rad += scattering * sky_amb * sky_weight;
      }
    }
    ${
      useAlphaResolve
        ? `if (sky_alpha_pending && max(sky_delta_rad.r, max(sky_delta_rad.g, sky_delta_rad.b)) > 1.0e-6) {
      if (!fog_alpha_push_ray(sample_world, 0.08, sky_alpha_dir, 22.0, sky_delta_rad, &fog_alpha_head${directionalIncident?", inc_sky_head,max(sky_delta_rad-inc_sky_camera,vec3f(0.0))":""})) {
        fog_alpha_overflow = true;
      }
    }`
        : ""
    }

    // 2c. Local point & spot lights via 3D clustered LocalLightWork (SPARSE mode) or DIRECT fallback.
    ${
      withLocalLights
        ? `if ((fog.control_and_counts.x & FOG_FLAG_LOCAL_LIGHTS_BIT) != 0u) {
      let abi_ok =
        local_light_work.abi == 1u &&
        local_light_work.epoch == local_light_params.context.x &&
        local_light_work.frame == local_light_params.context.y &&
        local_light_work.publication == local_light_params.context.z &&
        local_light_work.admitted == local_light_params.context.w &&
        (local_light_work.flags & 12u) == 0u;
      if (abi_ok) {
        let z0_d = fog_froxel_slice_to_depth(f32(id.z) / dims_f.z, near_m, far_m);
        let z1_d = fog_froxel_slice_to_depth(f32(id.z + 1u) / dims_f.z, near_m, far_m);
        let froxel_dz = max(z1_d - z0_d, 0.05);
        var range = LocalLightLookup(0u, 0u);
        if (local_light_work.mode == 2u) {
          let view_depth = max(-(local_light_params.view * vec4f(sample_world, 1.0)).z, local_light_params.depth.x);
          let pixel = min(
            vec2u(jittered_uv * vec2f(local_light_params.grid.xy)),
            max(local_light_params.grid.xy, vec2u(1u)) - vec2u(1u)
          );
          let cluster_idx = local_light_cluster(pixel, view_depth, local_light_params);
          if (cluster_idx < arrayLength(&local_light_lookup)) {
            range = local_light_lookup[cluster_idx];
          }
        }
        let raw_count = fog_local_light_receiver_count(range.count);
        let light_count = ${directionalIncident?"raw_count":"select(raw_count, min(raw_count, fog.control_and_counts.w), local_light_work.mode == 1u && fog.control_and_counts.w > 0u)"};
        for (var li = 0u; li < light_count; li++) {
          let tuple = fog_local_light_receiver_tuple(li, range.offset, range.count);
          var dup = false;
          for (var k = 0u; k < li; k++) {
            if (fog_local_light_receiver_tuple(k, range.offset, range.count) == tuple) {
              dup = true;
              break;
            }
          }
          if (!dup) {
            let oct_idx_l = ((local_id.z >> 1u) << 2u) | ((local_id.y >> 1u) << 1u) | (local_id.x >> 1u);
            in_scattering += fog_eval_local_light(tuple, sample_world, view_dir, scattering, mean_extinction, effective_g, froxel_dz, ms_enable, oct_idx_l, lid,&visibility_pending${directionalIncident?", &inc_head,&inc_valid,&inc_camera":""}${useAlphaResolve ? ", &fog_alpha_head, &fog_alpha_overflow" : ""});
          }
        }
      }else{${directionalIncident?"inc_valid=false;":""}}
    }`
        : ""
    }

    // 2d. W6 lightning flash slot (0 when inactive).
    in_scattering += scattering * fog.lightning_flash_and_sky.rgb * FOG_INV_4PI;
  }

  // 2e. UE5-style custom fog emissive / ambient floor (0 when inactive; integrates to emissive * (1 - T)).
  if (mean_extinction > 1e-8) {
    in_scattering += fog_emissive_color(fog) * ${rgbExtinction?"extinction":"mean_extinction"};
  }

  ${
    useAlphaResolve
      ? `if (!fog_alpha_overflow && fog_alpha_head != 0xffffffffu) {
    let fslot = atomicAdd(&fog_alpha_args[15], 1u);
    if (fslot < fog_alpha_cfg[0].y) {
      atomicMax(&fog_alpha_args[12], fslot / 64u + 1u);
      let fbase = fog_alpha_cfg[0].z + fslot * ${FOG_ALPHA_FROXEL_RECORD_VEC4S}u;
      fog_alpha_entries[fbase + 0u] = vec4u(id.x, id.y, id.z, fog_alpha_head);
      fog_alpha_entries[fbase + 1u] = vec4u(
        bitcast<u32>(in_scattering.x),
        bitcast<u32>(in_scattering.y),
        bitcast<u32>(in_scattering.z),
        bitcast<u32>(mean_extinction)
      );
      fog_alpha_entries[fbase + 2u] = vec4u(
        bitcast<u32>(history.x),
        bitcast<u32>(history.y),
        bitcast<u32>(history.z),
        bitcast<u32>(history.w)
      );
      fog_alpha_entries[fbase + 3u] = vec4u(
        bitcast<u32>(reproject_amount),
        bitcast<u32>(motion_froxels),
        u32(visibility_pending),
        0u
      );
    } else {
      atomicAdd(&fog_alpha_args[23], 1u);
      fog_alpha_overflow = true;
    }
  }`
      : ""
  }

  let pending=visibility_pending${useAlphaResolve?"||fog_alpha_overflow||fog_alpha_head!=0xffffffffu":""};
  ${directionalIncident?`fog_inc_cell_store(id,dims,inc_head,inc_valid&&!visibility_pending${useAlphaResolve?"&&!fog_alpha_overflow":""},max(in_scattering-inc_camera,vec3f(0.0)),inc_env,effective_g,inc_sky,inc_env_enabled,inc_sky_enabled,extinction,field.valid,${useAlphaResolve?"fog_alpha_head!=0xffffffffu":"false"});`:""}
  let current = fog_apply_temporal_blend(
    in_scattering,mean_extinction,history,select(reproject_amount,0.0,pending),
    motion_froxels,fog.lightning_flash_and_sky.rgb
  );

  textureStore(output_scatter,id,fog_scatter_encode(current,pending));
  ${rgbExtinction?"textureStore(output_extinction,id,vec4f(clamp(extinction,vec3f(0.0),vec3f(65504.0)),f32(field.valid)));":""}
  ${
    useAlphaResolve
      ? `}
  if (fog_alpha_overflow) {
    if (lid < 32u) {
      atomicOr(&wg_ov_lo, 1u << lid);
    } else {
      atomicOr(&wg_ov_hi, 1u << (lid - 32u));
    }
  }
  workgroupBarrier();
  if (lid == 0u) {
    let lo = atomicLoad(&wg_ov_lo);
    let hi = atomicLoad(&wg_ov_hi);
    if ((lo | hi) != 0u) {
      let out_word = fog_alpha_cfg[1].w;
      let bslot = atomicAdd(&fog_alpha_args[out_word], 1u);
      if (bslot < fog_alpha_cfg[0].w) {
        let packed_brick = (wg_id.x & 0x3ffu) | ((wg_id.y & 0x3ffu) << 10u) | ((wg_id.z & 0x3ffu) << 20u);
        fog_alpha_entries[fog_alpha_cfg[1].z + bslot] = vec4u(packed_brick, lo, hi, 0u);
      }
    }
  }`
      : ""
  }
}

fn env_top_minus_bottom(env: PhysicalEnvironmentParameters) -> f32 {
  return env.top_radius - env.bottom_radius;
}
`;
}

/**
 * Pass 1C (`FogView/ResolveAlphaFroxels`): Dispatched indirectly only for froxels whose
 * local-light or sky-visibility Core8 queries encountered an Unknown alpha candidate.
 * Consumes `GiCore8AlphaTrace` results (`compact.y == 0xffffffffu` iff proven visible through
 * all alpha holes; `< 0xfffffffeu` blocked; `0xfffffffeu` unresolved -> stays conservative 0),
 * adds exact linear radiance deltas, applies the identical temporal blend, and stores into `output_scatter`.
 */
export function volumetricFogResolveAlphaWgsl(directionalIncident=false):string {return /* wgsl */ `
${FOG_CORE_TYPES_WGSL}
${FOG_SCATTER_QUALIFICATION_WGSL}
${FOG_TEMPORAL_BLEND_WGSL}

struct Core8AlphaState {
  afterAndPhase: vec4u,
  compact: vec4u,
}

@group(0) @binding(0) var<uniform> fog: FogParameters;
@group(0) @binding(1) var<storage, read> fog_alpha_entries: array<vec4u>;
@group(0) @binding(2) var<storage, read> fog_alpha_state: array<Core8AlphaState>;
@group(0) @binding(3) var<storage, read> fog_alpha_args: array<u32>;
@group(0) @binding(4) var<uniform> fog_alpha_cfg: vec4u; // x=maxRays, y=maxFroxels, z=froxelVec4Base
@group(0) @binding(5) var output_scatter: texture_storage_3d<rgba16float, write>;
${directionalIncident?FOG_INCIDENT_WRITE_WGSL.replace("@binding(16)","@binding(6)"):""}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let count = min(fog_alpha_cfg.y, fog_alpha_args[15]);
  if (gid.x >= count) {
    return;
  }
  let fbase = fog_alpha_cfg.z + gid.x * ${FOG_ALPHA_FROXEL_RECORD_VEC4S}u;
  let w0 = fog_alpha_entries[fbase + 0u];
  let w1 = fog_alpha_entries[fbase + 1u];
  let w2 = fog_alpha_entries[fbase + 2u];
  let w3 = fog_alpha_entries[fbase + 3u];
  let coord = w0.xyz;
  var ray_idx = w0.w;
  var in_scattering = vec3f(bitcast<f32>(w1.x), bitcast<f32>(w1.y), bitcast<f32>(w1.z));
  let mean_extinction = bitcast<f32>(w1.w);
  let history = vec4f(bitcast<f32>(w2.x), bitcast<f32>(w2.y), bitcast<f32>(w2.z), bitcast<f32>(w2.w));
  let reproject_amount = bitcast<f32>(w3.x);
  let motion_froxels = bitcast<f32>(w3.y);
  var pending=w3.z!=0u;
  ${directionalIncident?"let o=fog_inc_load(2)+fog_inc_cell_id(coord,vec3u(fog.grid_dims_and_far.xyz))*16u;let old_flag=fog_inc_load(o+1u);var inc_ok=(old_flag&8u)!=0u;var inc_head=fog_inc_load(o);var inc_iso=bitcast<vec3f>(vec3u(fog_inc_load(o+2u),fog_inc_load(o+3u),fog_inc_load(o+4u)));":""}

  for (var iter = 0u; iter < 64u && ray_idx != 0xffffffffu; iter++) {
    if (ray_idx >= fog_alpha_cfg.x) {
      pending=true;break;
    }
    let rbase = ray_idx * ${directionalIncident?2:FOG_ALPHA_RAY_PAYLOAD_VEC4S}u;
    let r0 = fog_alpha_entries[rbase];
    let contrib = vec3f(bitcast<f32>(r0.x), bitcast<f32>(r0.y), bitcast<f32>(r0.z));
    let next_ray = r0.w;
    let compact_y = fog_alpha_state[ray_idx].compact.y;
    // Only proven visibility (0xffffffffu) adds light; solid (< 0xfffffffeu) and unresolved (0xfffffffeu)
    // remain strictly conservative 0.0 (never silently treated as visible).
    if (compact_y == 0xffffffffu) {
      in_scattering += contrib;
      ${directionalIncident?"let payload=fog_alpha_entries[rbase+1u];inc_iso+=bitcast<vec3f>(payload.xyz);var edge=payload.w;var last=FOG_INCIDENT_NONE;for(var i=0u;edge!=FOG_INCIDENT_NONE&&i<fog_inc_load(1);i++){if edge>=fog_inc_load(1){inc_ok=false;break;}last=edge;edge=fog_inc_load(fog_inc_load(4)+edge*12u+3u);}if edge!=FOG_INCIDENT_NONE{inc_ok=false;}else if last!=FOG_INCIDENT_NONE{fog_inc_store(fog_inc_load(4)+last*12u+3u,inc_head);inc_head=payload.w;}":""}
    } else if compact_y==0xfffffffeu {pending=true;}
    ray_idx = next_ray;
  }
  if ray_idx!=0xffffffffu {pending=true;}
  ${directionalIncident?"fog_inc_vec(o+2u,inc_iso);fog_inc_store(o,inc_head);fog_inc_store(o+1u,(old_flag&~1u)|u32(inc_ok&&!pending));":""}
  let current = fog_apply_temporal_blend(
    in_scattering,mean_extinction,history,select(reproject_amount,0.0,pending),
    motion_froxels,fog.lightning_flash_and_sky.rgb
  );
  textureStore(output_scatter,coord,fog_scatter_encode(current,pending));
}
`;}
export const VOLUMETRIC_FOG_RESOLVE_ALPHA_WGSL=volumetricFogResolveAlphaWgsl(false);

/**
 * In-pass 1-thread reset between Pass 0 and an on-demand overflow brick pass:
 * preserves Pass 0 demand telemetry (when step_cfg.z == 1), clamps the incoming overflow brick
 * indirect count to maxBricks, and clears wave/resolve/next-overflow indirect headers inside
 * the same compute pass (zero pass split, zero clearBuffer).
 */
export const VOLUMETRIC_FOG_RESET_ALPHA_STEP_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> fog_alpha_args: array<u32>;
@group(0) @binding(1) var<storage, read_write> ov_dispatch_args: vec4u;
@group(0) @binding(2) var<uniform> step_cfg: vec4u; // x=inArgWord, y=outArgWord, z=recordPass0, w=maxBricks

@compute @workgroup_size(1)
fn main() {
  if (step_cfg.z != 0u) {
    fog_alpha_args[24] = fog_alpha_args[3];
    fog_alpha_args[25] = fog_alpha_args[15];
    fog_alpha_args[26] = fog_alpha_args[16];
  }
  let in_bricks = min(fog_alpha_args[step_cfg.x], step_cfg.w);
  ov_dispatch_args = vec4u(in_bricks, 1u, 1u, 0u);
  fog_alpha_args[0] = 0u;  fog_alpha_args[1] = 1u;  fog_alpha_args[2] = 1u;  fog_alpha_args[3] = 0u;
  fog_alpha_args[4] = 0u;  fog_alpha_args[5] = 1u;  fog_alpha_args[6] = 1u;  fog_alpha_args[7] = 0u;
  fog_alpha_args[8] = 0u;  fog_alpha_args[9] = 1u;  fog_alpha_args[10] = 1u; fog_alpha_args[11] = 0u;
  fog_alpha_args[12] = 0u; fog_alpha_args[13] = 1u; fog_alpha_args[14] = 1u; fog_alpha_args[15] = 0u;
  let ow = step_cfg.y;
  fog_alpha_args[ow + 0u] = 0u;
  fog_alpha_args[ow + 1u] = 1u;
  fog_alpha_args[ow + 2u] = 1u;
}
`;

/**
 * Pass 2 (`Fog/Integrate`): Godot-style 5-tap XY spatial denoise cross filter + exact startDistance sub-slice
 * masking + energy-conserving analytical Beer-Lambert integration along Froxel Z slices.
 */
export const VOLUMETRIC_FOG_INTEGRATE_WGSL = /* wgsl */ `
${FOG_CORE_TYPES_WGSL}
${FOG_SCATTER_QUALIFICATION_WGSL}

@group(0) @binding(0) var<uniform> fog: FogParameters;
@group(0) @binding(1) var scatter_volume: texture_3d<f32>;
@group(0) @binding(2) var output_integrated: texture_storage_3d<rgba16float, write>;

var<workgroup> wg_slice: array<vec4f, 100>;
var<workgroup> wg_row_max_a: array<f32, 8>;
var<workgroup> wg_tile_occluded: u32;

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = textureDimensions(output_integrated);
  let in_bounds = all(id.xy < dims.xy);
  let dims_f = vec3f(max(dims, vec3u(1u)));
  let max_xy = vec2i(max(dims.xy, vec2u(1u))) - vec2i(1);
  let near_m = max(fog.camera_world_and_near.w, 0.05);
  let far_m = max(fog.grid_dims_and_far.w, near_m + 1.0);
  let camera_world = fog.camera_world_and_near.xyz;
  let start_dist = max(fog.camera_forward_and_start.w, 0.0);
  let use_filter = (fog.control_and_counts.x & FOG_FLAG_SPATIAL_FILTER_BIT) != 0u;
  let filter_strength = select(0.0, clamp(fog.inscatter_exp_and_filter.y, 0.0, 1.0), use_filter);

  var inv_cos_view = 1.0;
  if (in_bounds) {
    let uv = (vec2f(id.xy) + 0.5) / dims_f.xy;
    let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
    let near_clip = fog.inv_view_proj * vec4f(ndc, 1.0, 1.0);
    let ray_dir = normalize(near_clip.xyz / near_clip.w - camera_world);
    let center_clip = fog.inv_view_proj * vec4f(0.0, 0.0, 1.0, 1.0);
    let forward_dir = normalize(center_clip.xyz / center_clip.w - camera_world);
    inv_cos_view = 1.0 / max(dot(ray_dir, forward_dir), 0.1);
  }

  let base_xy = vec2i(wg_id.xy) * 8 - vec2i(1);
  let l_idx = (local_id.y + 1u) * 10u + (local_id.x + 1u);
  let cx = i32(id.x);
  let cy = i32(id.y);
  let slice_step = pow(far_m / near_m, 1.0 / dims_f.z);

  var accum_l = vec3f(0.0);
  var accum_t = 1.0;
  var prev_depth = 0.0;
  var cur_end = near_m;
  var ray_occluded = false;

  if (filter_strength > 0.001) {
    let filtered_z_limit = min(dims.z, 40u);
    var stopped_early = false;
    for (var z = 0u; z < filtered_z_limit; z++) {
      cur_end = select(cur_end * slice_step, near_m * slice_step, z == 0u);
      let iz = i32(z);
      for (var t_idx = lid; t_idx < 100u; t_idx += 64u) {
        let tx = clamp(base_xy.x + i32(t_idx % 10u), 0, max_xy.x);
        let ty = clamp(base_xy.y + i32(t_idx / 10u), 0, max_xy.y);
        wg_slice[t_idx] = textureLoad(scatter_volume, vec3i(tx, ty, iz), 0);
      }
      workgroupBarrier();

      if (in_bounds) {
        let ray_t0 = prev_depth * inv_cos_view;
        let ray_t1 = cur_end * inv_cos_view;
        let ds = max(ray_t1 - max(ray_t0, start_dist), 0.0);
        prev_depth = cur_end;
        if (!ray_occluded && ds > 1e-6) {
          let raw_sample = wg_slice[l_idx];
          if (raw_sample.a==FOG_SCATTER_OCCLUDED) {
            ray_occluded = true;
          } else {
            var sample_val=fog_sanitize_vec4(fog_scatter_decode(raw_sample));
            if !fog_scatter_pending(raw_sample) {
              let neighbours=array<u32,4>(l_idx-1u,l_idx+1u,l_idx-10u,l_idx+10u);
              var filtered=sample_val*0.5;var weight=0.5;
              for(var k=0u;k<4u;k++){
                let n=wg_slice[neighbours[k]];
                if !fog_scatter_pending(n){filtered+=fog_sanitize_vec4(fog_scatter_decode(n))*0.125;weight+=0.125;}
              }
              sample_val=mix(sample_val,filtered/weight,filter_strength);
            }
            let in_scat = sample_val.rgb;
            let extinction = sample_val.a;
            let sample_t = exp(-min(extinction * ds, 60.0));
            let s_int = select(in_scat * ds, (in_scat - in_scat * sample_t) / extinction, extinction > 1e-5);
            accum_l += accum_t * s_int;
            accum_t *= sample_t;
          }
        }
        textureStore(
          output_integrated,
          vec3u(id.xy, z),
          vec4f(clamp(accum_l, vec3f(0.0), vec3f(65000.0)), clamp(accum_t, 0.0, 1.0))
        );
      }
      if (local_id.x == 0u) {
        let rb = (local_id.y + 1u) * 10u;
        wg_row_max_a[local_id.y] = max(
          max(max(fog_scatter_decode(wg_slice[rb + 1u]).a, fog_scatter_decode(wg_slice[rb + 2u]).a), max(fog_scatter_decode(wg_slice[rb + 3u]).a, fog_scatter_decode(wg_slice[rb + 4u]).a)),
          max(max(fog_scatter_decode(wg_slice[rb + 5u]).a, fog_scatter_decode(wg_slice[rb + 6u]).a), max(fog_scatter_decode(wg_slice[rb + 7u]).a, fog_scatter_decode(wg_slice[rb + 8u]).a))
        );
      }
      workgroupBarrier();
      if (lid == 0u) {
        let tile_max_a = max(
          max(max(wg_row_max_a[0], wg_row_max_a[1]), max(wg_row_max_a[2], wg_row_max_a[3])),
          max(max(wg_row_max_a[4], wg_row_max_a[5]), max(wg_row_max_a[6], wg_row_max_a[7]))
        );
        wg_tile_occluded = select(0u, 1u, z >= 2u && tile_max_a < 0.0);
      }
      if (workgroupUniformLoad(&wg_tile_occluded) != 0u) {
        stopped_early = true;
        if (in_bounds) {
          let final_val = vec4f(clamp(accum_l, vec3f(0.0), vec3f(65000.0)), clamp(accum_t, 0.0, 1.0));
          for (var zr = z + 1u; zr < dims.z; zr++) {
            textureStore(output_integrated, vec3u(id.xy, zr), final_val);
          }
        }
        break;
      }
    }
    if (!stopped_early && in_bounds) {
      for (var z = filtered_z_limit; z < dims.z; z++) {
        cur_end = cur_end * slice_step;
        let ray_t0 = prev_depth * inv_cos_view;
        let ray_t1 = cur_end * inv_cos_view;
        let ds = max(ray_t1 - max(ray_t0, start_dist), 0.0);
        prev_depth = cur_end;
        if (!ray_occluded && ds > 1e-6) {
          let raw_sample = textureLoad(scatter_volume, vec3i(cx, cy, i32(z)), 0);
          if (raw_sample.a==FOG_SCATTER_OCCLUDED) {
            ray_occluded = true;
          } else {
            let sample_val = fog_sanitize_vec4(fog_scatter_decode(raw_sample));
            let in_scat = sample_val.rgb;
            let extinction = sample_val.a;
            let sample_t = exp(-min(extinction * ds, 60.0));
            let s_int = select(in_scat * ds, (in_scat - in_scat * sample_t) / extinction, extinction > 1e-5);
            accum_l += accum_t * s_int;
            accum_t *= sample_t;
          }
        }
        textureStore(
          output_integrated,
          vec3u(id.xy, z),
          vec4f(clamp(accum_l, vec3f(0.0), vec3f(65000.0)), clamp(accum_t, 0.0, 1.0))
        );
      }
    }
  } else if (in_bounds) {
    for (var z = 0u; z < dims.z; z++) {
      cur_end = select(cur_end * slice_step, near_m * slice_step, z == 0u);
      let ray_t0 = prev_depth * inv_cos_view;
      let ray_t1 = cur_end * inv_cos_view;
      let ds = max(ray_t1 - max(ray_t0, start_dist), 0.0);
      prev_depth = cur_end;
      if (!ray_occluded && ds > 1e-6) {
        let raw_sample = textureLoad(scatter_volume, vec3i(cx, cy, i32(z)), 0);
        if (raw_sample.a==FOG_SCATTER_OCCLUDED) {
          ray_occluded = true;
        } else {
          let sample_val = fog_sanitize_vec4(fog_scatter_decode(raw_sample));
          let in_scat = sample_val.rgb;
          let extinction = sample_val.a;
          let sample_t = exp(-min(extinction * ds, 60.0));
          let s_int = select(in_scat * ds, (in_scat - in_scat * sample_t) / extinction, extinction > 1e-5);
          accum_l += accum_t * s_int;
          accum_t *= sample_t;
        }
      }
      textureStore(
        output_integrated,
        vec3u(id.xy, z),
        vec4f(clamp(accum_l, vec3f(0.0), vec3f(65000.0)), clamp(accum_t, 0.0, 1.0))
      );
    }
  }
}
`;


/** Private chromatic froxel profile: actual current RGB extinction and
 * accumulated RGB transmittance have an independent physical owner. */
export function volumetricFogIntegrateWgsl(rgbExtinction=false):string {
  if(!rgbExtinction)return VOLUMETRIC_FOG_INTEGRATE_WGSL;
  let code=VOLUMETRIC_FOG_INTEGRATE_WGSL;
  const replace=(from:string,to:string)=>{if(!code.includes(from))throw new Error("RGB fog integration source drift: "+from);code=code.split(from).join(to);};
  replace("@group(0) @binding(2) var output_integrated: texture_storage_3d<rgba16float, write>;",`@group(0) @binding(2) var output_integrated: texture_storage_3d<rgba16float, write>;
@group(0) @binding(3) var extinction_volume:texture_3d<f32>;
@group(0) @binding(4) var output_transmittance:texture_storage_3d<rgba16float,write>;
var<workgroup> wg_extinction:array<vec4f,100>;
fn fog_rgb_integrated_store(coord:vec3u,l:vec3f,t:vec3f,valid:bool) {
  let trans=clamp(t,vec3f(0.0),vec3f(1.0));
  textureStore(output_integrated,coord,vec4f(clamp(l,vec3f(0.0),vec3f(65000.0)),dot(trans,vec3f(0.33333334))));
  textureStore(output_transmittance,coord,vec4f(trans,f32(valid)));
}`);
  replace("var accum_t = 1.0;","var accum_t=vec3f(1.0);var accum_valid=true;");
  replace("wg_slice[t_idx] = textureLoad(scatter_volume, vec3i(tx, ty, iz), 0);", "wg_slice[t_idx] = textureLoad(scatter_volume, vec3i(tx, ty, iz), 0);wg_extinction[t_idx]=textureLoad(extinction_volume,vec3i(tx,ty,iz),0);");
  replace("var sample_val=fog_sanitize_vec4(fog_scatter_decode(raw_sample));", "var sample_val=fog_sanitize_vec4(fog_scatter_decode(raw_sample));var ext_value=wg_extinction[l_idx].rgb;accum_valid=accum_valid&&!fog_scatter_pending(raw_sample)&&wg_extinction[l_idx].a>0.5;");
  replace("var filtered=sample_val*0.5;var weight=0.5;","var filtered=sample_val*0.5;var filtered_ext=ext_value*0.5;var weight=0.5;");
  replace("if !fog_scatter_pending(n){filtered+=fog_sanitize_vec4(fog_scatter_decode(n))*0.125;weight+=0.125;}","if !fog_scatter_pending(n)&&wg_extinction[neighbours[k]].a>0.5 {filtered+=fog_sanitize_vec4(fog_scatter_decode(n))*0.125;filtered_ext+=wg_extinction[neighbours[k]].rgb*0.125;weight+=0.125;}");
  replace("sample_val=mix(sample_val,filtered/weight,filter_strength);","sample_val=mix(sample_val,filtered/weight,filter_strength);ext_value=mix(ext_value,filtered_ext/weight,filter_strength);");
  code=code.replace("let extinction = sample_val.a;","let extinction=max(ext_value,vec3f(0.0));");
  replace("let extinction = sample_val.a;","let ext_sample=textureLoad(extinction_volume,vec3i(cx,cy,i32(z)),0);let extinction=max(ext_sample.rgb,vec3f(0.0));accum_valid=accum_valid&&!fog_scatter_pending(raw_sample)&&ext_sample.a>0.5;");
  replace("exp(-min(extinction * ds, 60.0))","exp(-min(extinction*ds,vec3f(60.0)))");
  replace("(in_scat - in_scat * sample_t) / extinction, extinction > 1e-5","(in_scat-in_scat*sample_t)/max(extinction,vec3f(1e-20)),extinction>vec3f(1e-5)");
  code=code.replace(/textureStore\(\s*output_integrated,\s*vec3u\(id\.xy, z\),\s*vec4f\(clamp\(accum_l, vec3f\(0\.0\), vec3f\(65000\.0\)\), clamp\(accum_t, 0\.0, 1\.0\)\)\s*\);/g,"fog_rgb_integrated_store(vec3u(id.xy,z),accum_l,accum_t,accum_valid);");
  replace("let final_val = vec4f(clamp(accum_l, vec3f(0.0), vec3f(65000.0)), clamp(accum_t, 0.0, 1.0));", "");
  replace("textureStore(output_integrated, vec3u(id.xy, zr), final_val);","fog_rgb_integrated_store(vec3u(id.xy,zr),accum_l,accum_t,accum_valid);");
  if(code.includes("clamp(accum_t, 0.0, 1.0)"))throw new Error("RGB fog output transit source drift");
  return code;
}
