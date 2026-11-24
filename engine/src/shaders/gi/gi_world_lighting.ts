import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import { cloudBindingsWgsl, CLOUD_TRANSPORT_WGSL } from "../clouds.js";
import { GI_WORLD_CACHE_WGSL, GI_WORLD_TRACE_WGSL, giWorldBindingsWgsl } from "./gi_trace.js";

/** P2-3: the world lighting update is one pass. Hit radiance comes from the previous
 * frame (screen radiance history, reprojected); the voxel lighting passes are gone. */
export const GI_WORLD_LIGHTING_STAGES = Object.freeze(["cache_resolve"] as const);
export type GiWorldLightingStage = (typeof GI_WORLD_LIGHTING_STAGES)[number];

/** Binding numbers shared with GiWorldLighting's layouts. */
export const GI_WORLD_LIGHTING_BINDINGS = Object.freeze({
  world: Object.freeze({ group: 0, params: 0, field: 1, rows: 2, cache: 3, cacheAccumulate: 4 }),
  work: Object.freeze({ group: 1, frame: 0 }),
  lighting: Object.freeze({
    group: 2,
    lights: 0,
    localLights: 1,
    environment: 2,
    atmosphere: 3,
    transmittance: 4,
    scattering: 5,
    higherOrder: 6,
    atmosphereSampler: 7,
    clouds: 8
  })
});

const B = GI_WORLD_LIGHTING_BINDINGS;

/** Environment radiance for world/screen rays that Miss (leave the world): the
 * captured physical sky (with optional clouds) or the raw octahedral map. Bound by
 * screen probes through GiWorldLighting's capture group. */
export function giWorldEnvironmentWgsl(physical: boolean, clouds: boolean): string {
  const atmosphereBindings = physical
    ? /* wgsl */ `
@group(${B.lighting.group}) @binding(${B.lighting.atmosphere})
var<uniform> atmosphere: PhysicalEnvironmentParameters;

@group(${B.lighting.group}) @binding(${B.lighting.transmittance})
var transmittance: texture_2d<f32>;

@group(${B.lighting.group}) @binding(${B.lighting.scattering})
var scattering: texture_3d<f32>;

@group(${B.lighting.group}) @binding(${B.lighting.higherOrder})
var higher_order: texture_3d<f32>;

@group(${B.lighting.group}) @binding(${B.lighting.atmosphereSampler})
var atmosphere_sampler: sampler;
`
    : "";
  const cloudBindings = clouds ? cloudBindingsWgsl(B.lighting.group, B.lighting.clouds) + CLOUD_TRANSPORT_WGSL : "";
  const cloudSky = clouds
    ? /* wgsl */ `
  let start = cloud_planet(position, cloud_parameters);
  let intervals = cloud_intervals(start, direction, 200000.0, cloud_parameters);
  if (intervals.count > 0u) {
    let end = intervals.ranges[intervals.count - 1u].y;
    let optics = cloud_segment_footprint(start, direction, end, 2.0 / 128.0,
      transmittance, scattering, higher_order, atmosphere_sampler);
    let remaining = atmosphere_sky((start + direction * end) * 0.001, direction,
      normalize(atmosphere.sun_direction_world), transmittance, scattering, higher_order, atmosphere_sampler);
    value = (optics.luminance + optics.transmittance * remaining) * atmosphere.sky_luminance_scale;
  }`
    : "";
  const environment = physical
    ? /* wgsl */ `
  let planet = atmosphere_world_to_planet(position, atmosphere.world_to_unit);
  var value = atmosphere_sky(planet, direction, normalize(atmosphere.sun_direction_world),
    transmittance, scattering, higher_order, atmosphere_sampler) * atmosphere.sky_luminance_scale;
  ${cloudSky}
  // Surface sky-light scale, shared with the baked sky IBL so both GI sky rays
  // and the IBL fallback see the same sky energy (the visible sky is unscaled).
  return value * atmosphere.sky_ibl_scale;`
    : "return sample_native_environment_mip(environment_map, direction, 0u);";
  return /* wgsl */ `
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${physical ? atmosphereRuntimeWgsl() : ""}

// Lighting capture: environment
@group(${B.lighting.group}) @binding(${B.lighting.environment})
var environment_map: texture_2d<f32>;
${atmosphereBindings}
${cloudBindings}

fn gi_environment(position: vec3f, direction: vec3f) -> vec3f {
  ${environment}
}
`;
}

/**
 * cache_resolve: one lane per ring row. Folds the previous frame's brick radiance
 * cache samples (running mean over resolved frames with a 1/16 floor; half the
 * remaining error per frame during a lighting event) and sets the row's scale for this
 * frame's samples (twice the last sampled frame's peak). The row's key is the brick it
 * holds now: samples of a row that moved to another brick, or of a row not composed
 * yet, are dropped.
 */
export function giWorldLightingWgsl(): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${giWorldBindingsWgsl(B.world)}
${GI_WORLD_CACHE_WGSL}

struct GiLightingFrame {
  flags: vec4u,       // x lighting event response, yzw reserved
}

@group(${B.work.group}) @binding(${B.work.frame})
var<uniform> frame: GiLightingFrame;

const GI_CACHE_ALPHA_FLOOR: f32 = 0.0625;

fn cache_store(entry: u32, sh: array<vec3f, 4>, sky: f32, frames: u32, key: u32) {
  for (var i = 0u; i < 4u; i++) {
    for (var c = 0u; c < 3u; c++) {
      gi_world_cache[entry + i * 3u + c] = bitcast<u32>(sh[i][c]);
    }
  }
  gi_world_cache[entry + 12u] = bitcast<u32>(sky);
  gi_world_cache[entry + 13u] = frames;
  gi_world_cache[entry + 14u] = key;
}

@compute @workgroup_size(64)
fn cache_resolve(@builtin(global_invocation_id) id: vec3u) {
  let row = id.x;
  if (row >= gi_world.counts.x) {
    return;
  }
  let base = row * GI_CACHE_ACCUMULATE_WORDS;
  let samples = min(atomicExchange(&gi_world_cache_accumulate[base + 13u], 0u), GI_CACHE_MAX_SAMPLES);
  let peak = bitcast<f32>(atomicExchange(&gi_world_cache_accumulate[base + 14u], 0u));
  let used = bitcast<f32>(atomicLoad(&gi_world_cache_accumulate[base + 15u]));
  var sums: array<f32, 13>;
  for (var i = 0u; i < 13u; i++) {
    sums[i] = f32(bitcast<i32>(atomicExchange(&gi_world_cache_accumulate[base + i], 0u))) / GI_CACHE_FIXED;
  }
  if (peak > 0.0) {
    atomicStore(&gi_world_cache_accumulate[base + 15u], bitcast<u32>(2.0 * peak));
  }
  let held = gi_world_rows[row];
  if (held.w != GI_ROW_COMPOSED) {
    return;
  }
  let coord = bitcast<vec3i>(held.xyz);
  let dimension = gi_world.grid.y;
  let key = gi_world_cache_key(row / (dimension * dimension * dimension), coord);
  let entry = row * GI_CACHE_WORDS;
  if (gi_world_cache[entry + 14u] != key) {
    if (peak > 0.0 || samples > 0u) {
      cache_store(entry, array<vec3f, 4>(vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0)), 0.0, 0u, key);
    }
    return;
  }
  if (samples == 0u || !(used > 0.0)) {
    return;
  }
  let frames = gi_world_cache[entry + 13u];
  var alpha = max(1.0 / f32(frames + 1u), GI_CACHE_ALPHA_FLOOR);
  if (frame.flags.x != 0u) {
    alpha = max(alpha, 0.5);
  }
  let inverse = 1.0 / f32(samples);
  var sh = gi_world_cache_coefficients(entry);
  for (var i = 0u; i < 4u; i++) {
    sh[i] = mix(sh[i], vec3f(sums[i * 3u], sums[i * 3u + 1u], sums[i * 3u + 2u]) * (used * inverse), alpha);
  }
  let sky = mix(bitcast<f32>(gi_world_cache[entry + 12u]), sums[12] * inverse, alpha);
  cache_store(entry, sh, clamp(sky, 0.0, 1.0), min(frames + 1u, 65535u), key);
}
`;
}
