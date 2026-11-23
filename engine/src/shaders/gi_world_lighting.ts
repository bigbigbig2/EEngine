import { LIGHT_DATABASE_READ_WGSL } from "../gpu/LightDatabase.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "./native_environment_sample.js";
import { atmosphereRuntimeWgsl } from "./atmosphere/runtime.js";
import { cloudBindingsWgsl, CLOUD_TRANSPORT_WGSL } from "./clouds.js";
import { vsmSamplingWgsl } from "./vsm_sampling.js";
import { GI_WORLD_CACHE_ACCUMULATE_WGSL, GI_WORLD_CACHE_WGSL, GI_WORLD_TRACE_WGSL, giWorldBindingsWgsl } from "./gi_trace.js";

export const GI_WORLD_LIGHTING_STAGES = Object.freeze(["schedule", "direct", "gather", "publish"] as const);
export type GiWorldLightingStage = (typeof GI_WORLD_LIGHTING_STAGES)[number];

/** Binding numbers shared with GiWorldLighting's layouts. */
export const GI_WORLD_LIGHTING_BINDINGS = Object.freeze({
  world: Object.freeze({ group: 0, params: 0, bricks: 1, voxels: 2, control: 3, cache: 4, cacheAccumulate: 5 }),
  work: Object.freeze({ group: 1, frame: 0, items: 1 }),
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
  }),
  shadow: Object.freeze({ group: 3, constants: 0, descriptors: 1, atlas: 2 })
});

const B = GI_WORLD_LIGHTING_BINDINGS;

/**
 * World lighting update (scheme S §7.4): four fixed passes per frame.
 *   schedule: U occupied voxels from cold (new builds), visible (screen reads,
 *             one frame late) and age (round-robin pool cursor) buckets; also
 *             resolves the previous frame's brick radiance cache samples (V4)
 *   direct:   sun through VSM (resident pages, coarse fallback), database
 *             directional lights, nearest K local lights (unshadowed)
 *   gather:   R cosine rays per voxel through gi_world_trace; hit reads the
 *             committed voxel exitance (Jacobi), miss reads the environment,
 *             step exhaustion the brick radiance cache
 *   publish:  M4 Welford/confidence/epoch blend into the committed record; the
 *             update's rays become one cache sample of the voxel's brick
 * Faces store incident irradiance / pi (ambient cube). Pass count is independent
 * of light count and material count.
 *
 * Solstice 7f12a9e7 MIT: cosine sampling/PCG retained from M4 (gi_voxel-LICENSE.txt).
 */
/** Environment radiance for world/screen rays that Miss (leave the world): the
 * captured physical sky (with optional clouds) or the raw octahedral map. Shared
 * by world lighting and screen probes; both bind GiWorldLighting's capture group. */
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

export function giWorldLightingWgsl(physical: boolean, clouds: boolean): string {
  const sunColor = physical
    ? "atmosphere_sun_irradiance(position, atmosphere, transmittance, atmosphere_sampler)"
    : "frame.sun_irradiance.xyz";
  const sunClouds = clouds ? "color *= cloud_solar_world(position);" : "";
  return /* wgsl */ `
const PI: f32 = 3.141592653589793;
fn saturate(v: f32) -> f32 {
  return clamp(v, 0.0, 1.0);
}
${LIGHT_DATABASE_READ_WGSL}
${giWorldEnvironmentWgsl(physical, clouds)}
${GI_WORLD_TRACE_WGSL}
${giWorldBindingsWgsl({ ...B.world, writableVoxels: true })}
${GI_WORLD_CACHE_WGSL}
${GI_WORLD_CACHE_ACCUMULATE_WGSL}
${vsmSamplingWgsl(false, "point")}

struct GiLightingFrame {
  work: vec4u,        // updates per frame, gather rays, frame serial, lighting epoch (16 bits)
  lights: vec4u,      // database directional lights on, local light count, local lights per voxel, sun on
  shadow: vec4u,      // VSM bound, lighting event response (W8), reserved, reserved
  policy: vec4f,      // alpha floor, refresh frames, origin offset (voxels), maximum gather distance
  sun_direction: vec4f,
  sun_irradiance: vec4f,
}

// Frame work
@group(${B.work.group}) @binding(${B.work.frame})
var<uniform> frame: GiLightingFrame;

@group(${B.work.group}) @binding(${B.work.items})
var<storage, read_write> work: array<vec4u>;

// Lighting capture
@group(${B.lighting.group}) @binding(${B.lighting.lights})
var<storage, read> lights: array<u32>;

@group(${B.lighting.group}) @binding(${B.lighting.localLights})
var<storage, read> local_lights: array<u32>;


// Directional VSM, already published for this frame
@group(${B.shadow.group}) @binding(${B.shadow.constants})
var<uniform> vsm_constants: VsmSamplingConstants;

@group(${B.shadow.group}) @binding(${B.shadow.descriptors})
var<storage, read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;

@group(${B.shadow.group}) @binding(${B.shadow.atlas})
var vsm_atlas_depth: texture_depth_2d;

// Declared for the shared VSM module only; the point filter never samples it,
// so the pipeline layout omits it.
@group(${B.shadow.group}) @binding(3)
var vsm_atlas_sampler: sampler;

var<workgroup> counters: array<atomic<u32>, 4>;

fn work_stride() -> u32 {
  return 1u + gi_world.capacity.w + frame.work.y * 2u;
}

fn gi_cosine(n: vec3f, index: u32, seed: u32) -> vec3f {
  let u = fract(vec2f(gi_unit_random(seed), gi_unit_random(seed + 5u)) + f32(index) * vec2f(0.7548776662, 0.5698402910));
  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let basis = mat3x3f(vec3f(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x),
    vec3f(b, sign_z + n.y * n.y * a, -n.y), n);
  let r = sqrt(u.x);
  let phi = 2.0 * PI * u.y;
  return normalize(basis * vec3f(r * cos(phi), r * sin(phi), sqrt(max(0.0, 1.0 - u.x))));
}

struct GiScheduledVoxel {
  valid: bool,
  voxel: u32,
  position: vec3f,
  normal: vec3f,
  normal_word: u32,
  h: f32,
  // Ring row of the voxel's own brick (its brick radiance cache entry).
  row: u32,
}

fn scheduled_voxel(index: u32) -> GiScheduledVoxel {
  var result: GiScheduledVoxel;
  let item = work[index * work_stride()];
  if (item.w == 0u) {
    return result;
  }
  let base = gi_world_slot_base(item.y);
  let key = bitcast<vec4i>(vec4u(gi_world_bricks[base + GI_SLOT_KEY], gi_world_bricks[base + GI_SLOT_KEY + 1u],
    gi_world_bricks[base + GI_SLOT_KEY + 2u], gi_world_bricks[base + GI_SLOT_KEY + 3u]));
  let h = gi_world_voxel_size(u32(key.w));
  let cell = vec3f(f32(item.z & 7u), f32((item.z >> 3u) & 7u), f32(item.z >> 6u));
  result.valid = true;
  result.voxel = item.x;
  result.h = h;
  result.position = vec3f(key.xyz) * (8.0 * h) + (cell + vec3f(0.5)) * h;
  result.normal_word = gi_world_voxel_word(item.x, GI_VOXEL_NORMAL);
  result.normal = gi_normal_unpack(result.normal_word);
  result.row = gi_world_row(u32(key.w), key.xyz);
  return result;
}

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

// V4 stage 2: fold the previous frame's samples of one ring row into its brick
// radiance cache entry (running mean over resolved frames with a 1/16 floor; half
// the remaining error per frame during a lighting event) and set the row's scale for
// this frame's samples (twice the last sampled frame's peak). The row's lookup key is
// this frame's: samples of a row that moved to another brick are dropped.
fn cache_resolve(row: u32) {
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
  let at = gi_world.offsets.x + row * 4u;
  let status = gi_world_bricks[at + 3u] & 0x7fu;
  if (status != GI_LOOKUP_SURFACE && status != GI_LOOKUP_EMPTY) {
    return;
  }
  let coord = bitcast<vec3i>(vec3u(gi_world_bricks[at], gi_world_bricks[at + 1u], gi_world_bricks[at + 2u]));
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
  if (frame.shadow.y != 0u) {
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

struct GiQueueTake {
  cold_first: u32,
  cold: u32,
  visible_first: u32,
  visible: u32,
  age: u32,
  cursor: u32,
}

// Read-only during schedule; publish advances heads from the identical values.
fn queue_take() -> GiQueueTake {
  var take: GiQueueTake;
  let updates = frame.work.x;
  let cold_tail = atomicLoad(&gi_world_control[GI_CONTROL_COLD_TAIL]);
  let cold_available = min(cold_tail - atomicLoad(&gi_world_control[GI_CONTROL_COLD_HEAD]), gi_world.queues.y);
  let visible_tail = atomicLoad(&gi_world_control[GI_CONTROL_VISIBLE_TAIL]);
  let visible_available = min(visible_tail - atomicLoad(&gi_world_control[GI_CONTROL_VISIBLE_HEAD]), gi_world.queues.w);
  take.cold_first = cold_tail - cold_available;
  take.cold = min(cold_available, updates);
  take.visible_first = visible_tail - visible_available;
  // W6: screen-read voxels take at most half of the remaining updates; the age
  // sweep keeps the other half so voxels no View reads (off-screen bounce
  // sources) still refresh after a lighting epoch change.
  take.visible = min(visible_available, (updates - take.cold) / 2u);
  take.age = updates - take.cold - take.visible;
  take.cursor = atomicLoad(&gi_world_control[GI_CONTROL_AGE_CURSOR]);
  return take;
}

// Cell of the rank-th occupied bit (inverse of the prefix-count addressing).
fn occupied_cell(slot: u32, rank: u32) -> u32 {
  let base = gi_world_slot_base(slot) + GI_SLOT_OCCUPANCY;
  var remaining = rank;
  for (var word = 0u; word < 16u; word++) {
    var bits = gi_world_bricks[base + word];
    let count = countOneBits(bits);
    if (remaining < count) {
      for (var skip = 0u; skip < remaining; skip++) {
        bits &= bits - 1u;
      }
      return word * 32u + firstTrailingBit(bits);
    }
    remaining -= count;
  }
  return GI_INVALID;
}

@compute @workgroup_size(64)
fn schedule(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < gi_world.offsets.w) {
    cache_resolve(id.x);
  }
  if (id.x >= frame.work.x) {
    return;
  }
  let take = queue_take();
  var voxel = GI_INVALID;
  if (id.x < take.cold) {
    voxel = atomicLoad(&gi_world_control[gi_world.queues.x + (take.cold_first + id.x) % gi_world.queues.y]);
  } else if (id.x < take.cold + take.visible) {
    let rank = take.visible_first + id.x - take.cold;
    voxel = atomicLoad(&gi_world_control[gi_world.queues.z + rank % gi_world.queues.w]);
  } else {
    let pool = gi_world.capacity.y * GI_CHUNK_VOXELS;
    voxel = (take.cursor + id.x - take.cold - take.visible) % pool;
  }
  var item = vec4u(voxel, GI_INVALID, GI_INVALID, 0u);
  if (voxel / GI_CHUNK_VOXELS < gi_world.capacity.y) {
    let owner = gi_world_bricks[gi_world.offsets.y + voxel / GI_CHUNK_VOXELS];
    if (owner != GI_INVALID) {
      let slot = owner & 0xffffu;
      let rank = (owner >> 16u) * GI_CHUNK_VOXELS + voxel % GI_CHUNK_VOXELS;
      let base = gi_world_slot_base(slot);
      if (gi_world_bricks[base + GI_SLOT_STATE] == GI_SLOT_BUILT && rank < gi_world_bricks[base + GI_SLOT_COUNT]) {
        let cell = occupied_cell(slot, rank);
        if (cell != GI_INVALID) {
          item = vec4u(voxel, slot, cell, 1u);
        }
      }
    }
  }
  work[id.x * work_stride()] = item;
}

// W8: sun visibility of a voxel from a view-independent VSM source. The view's own
// lookup picks the clip level by camera distance and prefers fine pages, which are
// resident only where the view needs them, and reads non-resident pages as lit; a
// voxel off screen then flipped between "shadowed" and "lit" as the camera turned,
// and every probe ray reading it flickered. The voxel instead reads the coarse page
// (mip 5) of the finest clip level that covers it, so its visibility only changes
// with the light, the casters, or when a clip window moves past it.
// y = 1 when such a page answered, 0 when none is resident (visibility unknown).
fn gi_sun_shadow(position: vec3f, normal: vec3f, direction: vec3f) -> vec2f {
  if (vsm_constants.depth_range.w == 0.0) {
    return vec2f(1.0, 1.0);
  }
  let light = (vsm_constants.light_view * vec4f(position, 1.0)).xyz;
  let reference_depth = (vsm_constants.depth_range.y - light.z) * vsm_constants.depth_range.z;
  let receiver_cosine = clamp(dot(normal, direction), 1e-3, 1.0);
  let angular_bias = vsm_constants.filter_params.x * (1.0 - receiver_cosine);
  for (var level = 0u; level < min(VSM_CLIP_LEVELS, vsm_constants.control.x); level++) {
    let query = vsm_lookup(level, light.xy, 5u);
    if (query.status == VSM_QUERY_OUTSIDE) {
      continue;
    }
    if (query.status == VSM_QUERY_EMPTY) {
      return vec2f(1.0, 1.0);
    }
    if (query.status == VSM_QUERY_COARSE) {
      let visibility = vsm_sample_query(query, light.xy, normal, reference_depth, angular_bias, vec2f(0.0), false, false);
      return vec2f(visibility, 1.0);
    }
  }
  return vec2f(1.0, 0.0);
}

fn add_light(faces: ptr<function, array<vec3f, 6>>, normal_word: u32, direction: vec3f, color: vec3f) {
  add_light_sided(faces, normal_word, direction, color, color);
}

// Light arriving with a separate visibility per side of the voxel surface: faces on
// the back of a two-sided voxel take back, every other face front (W6 closure B).
fn add_light_sided(faces: ptr<function, array<vec3f, 6>>, normal_word: u32, direction: vec3f,
    front: vec3f, back: vec3f) {
  let normal = gi_normal_unpack(normal_word);
  if (!(dot(normal, direction) > 0.0) && !gi_normal_two_sided(normal_word)) {
    return;
  }
  for (var slot = 0u; slot < gi_world.capacity.w; slot++) {
    let color = select(front, back, gi_world_face_is_back(normal_word, slot));
    (*faces)[slot] += color * (max(0.0, dot(gi_world_face_normal(normal_word, slot), direction)) / PI);
  }
}

@compute @workgroup_size(64)
fn direct(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.work.x) {
    return;
  }
  let surface = scheduled_voxel(id.x);
  if (!surface.valid) {
    return;
  }
  var faces: array<vec3f, 6>;
  let position = surface.position;
  let normal = surface.normal;
  // W8: the sun visibility is provisional when no view-independent page answered.
  var provisional = 0u;
  if (frame.lights.w != 0u) {
    let direction = frame.sun_direction.xyz;
    var color = ${sunColor};
    ${sunClouds}
    var back = color;
    if (gi_normal_two_sided(surface.normal_word)) {
      // Each side of a two-sided voxel is lit like a single-sided surface: only the
      // side facing the sun receives it. Lighting every sun-facing face lit the
      // other side's second-axis face too (performance layout keeps it on the
      // normal's side), so the shadowed front of a thin wall read the sunlit back's
      // light (Sponza arcade, closures B and C).
      let front_lit = dot(normal, direction) > 0.0;
      back = select(color, vec3f(0.0), front_lit);
      color = select(vec3f(0.0), color, front_lit);
    }
    if (frame.shadow.x != 0u && any(color + back > vec3f(0.0))) {
      var incident: GpuPrimitiveTypeTable;
      incident.direction = direction;
      incident.color = max(color, back);
      // One visibility test on the sun-facing side; a receiver facing away clamps its
      // cosine and the angular bias reads it as lit, so it is never sampled.
      let facing = select(normal, -normal, dot(normal, direction) < 0.0);
      let receiver = position + facing * surface.h * 0.75;
      // W8: view-independent coarse page first (gi_sun_shadow). Without one, the
      // view's lookup gives a first estimate; publish keeps a voxel's committed value
      // instead of replacing it with that estimate.
      var shadow = gi_sun_shadow(receiver, facing, direction);
      if (shadow.y < 0.5) {
        shadow.x = vsm_sample_directional(receiver, facing, incident, vec2f(0.0));
        provisional = 1u;
      }
      color *= shadow.x;
      back *= shadow.x;
    }
    add_light_sided(&faces, surface.normal_word, direction, color, back);
  }
  if (frame.lights.x != 0u) {
    let mask = directional_lights_iteration_mask(&lights);
    for (var slot = 0u; slot < 32u; slot++) {
      if ((mask & (1u << slot)) != 0u) {
        let incident = get_directional_light_info_by_index(&lights, slot);
        add_light(&faces, surface.normal_word, incident.direction, incident.color);
      }
    }
  }
  // Nearest K local lights in range (performance K = 4).
  var nearest_distance: array<f32, 8>;
  var nearest_id: array<u32, 8>;
  let wanted = min(frame.lights.z, 8u);
  for (var k = 0u; k < 8u; k++) {
    nearest_distance[k] = GI_FAR;
    nearest_id[k] = GI_INVALID;
  }
  for (var light = 0u; light < frame.lights.y; light++) {
    let identity = local_lights[light];
    let slot = identity & 0xffffffu;
    var incident: GpuPrimitiveTypeTable;
    if ((identity >> 24u) == 0u) {
      incident = get_point_light_info_by_index(&lights, slot, position);
    } else {
      incident = get_spot_light_info_by_index(&lights, slot, position);
    }
    if (!any(incident.color > vec3f(0.0))) {
      continue;
    }
    var candidate_distance = incident.distance;
    var candidate_id = identity;
    for (var k = 0u; k < wanted; k++) {
      if (candidate_distance < nearest_distance[k]) {
        let distance = nearest_distance[k];
        let previous = nearest_id[k];
        nearest_distance[k] = candidate_distance;
        nearest_id[k] = candidate_id;
        candidate_distance = distance;
        candidate_id = previous;
      }
    }
  }
  for (var k = 0u; k < wanted; k++) {
    let identity = nearest_id[k];
    if (identity == GI_INVALID) {
      break;
    }
    var incident: GpuPrimitiveTypeTable;
    if ((identity >> 24u) == 0u) {
      incident = get_point_light_info_by_index(&lights, identity & 0xffffffu, position);
    } else {
      incident = get_spot_light_info_by_index(&lights, identity & 0xffffffu, position);
    }
    add_light(&faces, surface.normal_word, incident.direction, incident.color);
  }
  let at = id.x * work_stride() + 1u;
  for (var slot = 0u; slot < gi_world.capacity.w; slot++) {
    // w of the first face: provisional sun visibility (W8).
    work[at + slot] = vec4u(bitcast<vec3u>(faces[slot]), select(0u, provisional, slot == 0u));
  }
}

@compute @workgroup_size(64)
fn gather(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (lane < 4u) {
    atomicStore(&counters[lane], 0u);
  }
  workgroupBarrier();
  let rays = frame.work.y;
  let item = id.x / max(rays, 1u);
  let ray = id.x % max(rays, 1u);
  if (item < frame.work.x) {
    let surface = scheduled_voxel(item);
    let at = item * work_stride() + 1u + gi_world.capacity.w + ray * 2u;
    if (surface.valid) {
      let seed = gi_pcg(surface.voxel * 9781u + frame.work.z * 6271u + ray * 13u);
      // Two-sided voxels gather every other ray from their back hemisphere (W6 S5b).
      let back = gi_normal_two_sided(surface.normal_word) && rays > 1u && (ray & 1u) == 1u;
      let side = select(surface.normal, -surface.normal, back);
      let direction = gi_cosine(side, frame.work.z * rays + ray, seed);
      let origin = surface.position + side * surface.h * frame.policy.z;
      var hit = gi_world_trace_continued(origin, direction, frame.policy.w, seed);
      // The receiver's own surface (another cell of it can reach up to one voxel in
      // front of this voxel's centre) is not an occluder: restart one voxel past a
      // near hit of the same surface.
      if (hit.status == GI_TRACE_HIT && hit.t < 2.0 * surface.h && gi_world_same_surface(hit.voxel, side)) {
        let skip = hit.t + surface.h;
        hit = gi_world_trace_continued(origin + direction * skip, direction, max(frame.policy.w - skip, 0.0), seed);
        hit.t += skip;
      }
      var radiance = vec3f(0.0);
      // Sky visibility of this ray (1 for a miss, the cache's for an exhausted ray).
      var sky = 0.0;
      let end = origin + direction * hit.t;
      if (hit.status == GI_TRACE_HIT) {
        radiance = gi_world_voxel_outgoing(hit.voxel, direction);
        atomicAdd(&counters[0], 1u);
      } else if (hit.status == GI_TRACE_EXHAUSTED) {
        // The step budget ran out among surfaces. W6 read the sky here (Sponza arcade
        // sky term 12x the path-traced reference). V4: the brick radiance cache at
        // the end point; before any entry there is resolved (cold start), the
        // exitance of the surfaces around the end point, then the sky.
        let cached = gi_world_cache_sample(end, direction);
        let nearest = gi_world_sample_outgoing(end, -direction);
        if (cached.valid) {
          radiance = cached.radiance;
          sky = cached.sky;
        } else if (nearest.a > 0.0) {
          radiance = nearest.rgb;
        } else {
          radiance = gi_environment(end, direction);
          sky = 1.0;
        }
        atomicAdd(&counters[2], 1u);
      } else {
        // Miss: the ray left the captured world or reached the gather distance.
        radiance = gi_environment(end, direction);
        sky = 1.0;
        atomicAdd(&counters[1], 1u);
      }
      work[at] = vec4u(bitcast<vec3u>(radiance), hit.status);
      work[at + 1u] = vec4u(bitcast<vec3u>(direction), bitcast<u32>(sky));
    }
  }
  workgroupBarrier();
  if (lane == 0u) {
    atomicAdd(&gi_world_control[GI_CONTROL_HITS], atomicLoad(&counters[0]));
    atomicAdd(&gi_world_control[GI_CONTROL_MISSES], atomicLoad(&counters[1]));
    atomicAdd(&gi_world_control[GI_CONTROL_EXHAUSTED], atomicLoad(&counters[2]));
    atomicAdd(&gi_world_control[GI_CONTROL_GATHER_RAYS],
      atomicLoad(&counters[0]) + atomicLoad(&counters[1]) + atomicLoad(&counters[2]));
  }
}

const GI_HISTORY_SAMPLES: u32 = 0x3fffu;

fn luminance(value: vec3f) -> f32 {
  return dot(value, vec3f(0.2126, 0.7152, 0.0722));
}

@compute @workgroup_size(64)
fn publish(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (lane < 4u) {
    atomicStore(&counters[lane], 0u);
  }
  workgroupBarrier();
  if (id.x == 0u) {
    let take = queue_take();
    atomicStore(&gi_world_control[GI_CONTROL_COLD_HEAD], take.cold_first + take.cold);
    atomicStore(&gi_world_control[GI_CONTROL_VISIBLE_HEAD], take.visible_first + take.visible);
    atomicStore(&gi_world_control[GI_CONTROL_AGE_CURSOR],
      (take.cursor + take.age) % (gi_world.capacity.y * GI_CHUNK_VOXELS));
  }
  let surface = scheduled_voxel(min(id.x, frame.work.x - 1u));
  if (id.x < frame.work.x && surface.valid) {
    let stride = work_stride();
    let at = id.x * stride + 1u;
    let faces = gi_world.capacity.w;
    let rays = frame.work.y;
    var target_faces: array<vec3f, 6>;
    var valid = true;
    for (var slot = 0u; slot < faces; slot++) {
      target_faces[slot] = bitcast<vec3f>(work[at + slot].xyz);
    }
    // W8: the sun visibility of this update came from the view's own lookup.
    let provisional = work[at].w != 0u;
    // Direct light alone (sun, lights), before the gather rays are added (W7 W1).
    var direct_faces = target_faces;
    // Cosine-sampled estimator of E_f / pi. The surface occludes its back hemisphere,
    // so front faces integrate over the n hemisphere; the back faces of a two-sided
    // voxel integrate over -n from its back rays (W6 S5b).
    let two_sided = gi_normal_two_sided(surface.normal_word);
    let back_rays = select(0u, rays / 2u, two_sided && rays > 1u);
    let front_rays = rays - back_rays;
    for (var ray = 0u; ray < rays; ray++) {
      let sample = work[at + faces + ray * 2u];
      let radiance = bitcast<vec3f>(sample.xyz);
      let direction = bitcast<vec3f>(work[at + faces + ray * 2u + 1u].xyz);
      if (!gi_finite3(radiance) || !gi_finite3(direction)) {
        valid = false;
        continue;
      }
      let back = back_rays > 0u && (ray & 1u) == 1u;
      // Own-normal face weight is exactly 1; other faces are clamped at grazing.
      let pdf_cosine = max(abs(dot(surface.normal, direction)), 0.0001);
      let count = f32(select(front_rays, back_rays, back));
      for (var slot = 0u; slot < faces; slot++) {
        if (back_rays > 0u && gi_world_face_is_back(surface.normal_word, slot) != back) {
          continue;
        }
        let weight = min(max(0.0, dot(gi_world_face_normal(surface.normal_word, slot), direction)) / pdf_cosine, 4.0);
        target_faces[slot] += radiance * (weight / count);
      }
    }
    if (valid) {
      // V4 stage 2: this update's rays as one brick radiance cache sample of the
      // voxel's brick: incident radiance L1 SH from the hemisphere means (1/pdf
      // weighted, pdf ~ cos), the unsampled back hemisphere of a single-sided voxel
      // taking the front mean like the screen probes' mirrored lower hemisphere.
      var sums: array<vec3f, 8>;
      var weights = vec2f(0.0);
      var sky = 0.0;
      for (var ray = 0u; ray < rays; ray++) {
        let radiance = bitcast<vec3f>(work[at + faces + ray * 2u].xyz);
        let info = work[at + faces + ray * 2u + 1u];
        let direction = bitcast<vec3f>(info.xyz);
        let side = select(0u, 1u, back_rays > 0u && (ray & 1u) == 1u);
        let w = 1.0 / max(abs(dot(surface.normal, direction)), 0.1);
        sums[side * 4u] += radiance * w;
        sums[side * 4u + 1u] += radiance * (w * direction.x);
        sums[side * 4u + 2u] += radiance * (w * direction.y);
        sums[side * 4u + 3u] += radiance * (w * direction.z);
        weights[side] += w;
        sky += bitcast<f32>(info.w);
      }
      var sh: array<vec3f, 4>;
      let front = 1.0 / max(weights.x, 1e-6);
      if (back_rays > 0u) {
        let back = 1.0 / max(weights.y, 1e-6);
        sh[0] = (0.282095 * 2.0 * PI) * (sums[0] * front + sums[4] * back);
        for (var axis = 0u; axis < 3u; axis++) {
          sh[axis + 1u] = (0.488603 * 2.0 * PI) * (sums[axis + 1u] * front + sums[axis + 5u] * back);
        }
      } else {
        let mean = sums[0] * front;
        sh[0] = (0.282095 * 4.0 * PI) * mean;
        for (var axis = 0u; axis < 3u; axis++) {
          sh[axis + 1u] = 0.488603 * (2.0 * PI * sums[axis + 1u] * front - PI * surface.normal[axis] * mean);
        }
      }
      gi_world_cache_add_row(surface.row, sh, sky / f32(max(rays, 1u)));
    }
    let base = surface.voxel * gi_world.capacity.z;
    let history = gi_world_voxels[base + GI_VOXEL_HISTORY];
    let statistics = unpack2x16float(gi_world_voxels[base + GI_VOXEL_STATISTICS]);
    let updated = gi_world_voxels[base + GI_VOXEL_UPDATED];
    let epoch = frame.work.w & 0xffffu;
    // History word: epoch (16) | pending change direction (2, W7) | samples (14).
    let samples = history & GI_HISTORY_SAMPLES;
    let pending = (history >> 14u) & 3u;
    let first = samples == 0u || (history >> 16u) != epoch;
    let count = select(min(samples + 1u, GI_HISTORY_SAMPLES), 1u, first);
    // Ambient-cube irradiance along the voxel normal drives the Welford statistics.
    var along = vec3f(0.0);
    for (var axis = 0u; axis < 3u; axis++) {
      let slot = gi_world_face_slot(surface.normal_word, axis, surface.normal[axis] >= 0.0);
      if (slot != GI_INVALID) {
        along += target_faces[slot] * surface.normal[axis] * surface.normal[axis];
      }
    }
    let target_luminance = luminance(along);
    var direct_along = vec3f(0.0);
    for (var axis = 0u; axis < 3u; axis++) {
      let slot = gi_world_face_slot(surface.normal_word, axis, surface.normal[axis] >= 0.0);
      if (slot != GI_INVALID) {
        direct_along += direct_faces[slot] * surface.normal[axis] * surface.normal[axis];
      }
    }
    let direct_luminance = luminance(direct_along);
    if (!valid || !(target_luminance >= 0.0) || target_luminance > 65000.0 * gi_world.scale.y) {
      atomicAdd(&counters[2], 1u);
    } else if (provisional && !first) {
      // W8: a view-dependent shadow estimate never replaces a committed voxel; the
      // voxel waits for its next update (age or screen bucket).
    } else {
      let mean = select(statistics.x, target_luminance, first);
      let variance = select(statistics.y, 0.0, first);
      let response = variance / max(mean * mean + variance, 0.00000001);
      let age = frame.work.z - updated;
      let age_weight = min(1.0, f32(age) / max(frame.policy.y, 1.0));
      let alpha_floor = frame.policy.x;
      // W6 R3: the relative-variance term let noisy voxels replace their value
      // outright (world flicker). Change detection instead: a target outside the
      // voxel's own noise band (3 sigma + 10%) is a lighting change, and the blend
      // ramps to 1 at twice the band; inside it the blend is 1/count to the floor.
      // W7 W1: an increase the direct light does not explain is confirmed only by a
      // second consecutive update above the band. Two gather rays make the target
      // heavy-tailed upwards (a voxel in sun shadow sees the sunlit courtyard
      // through a few openings): a single bright update replaced the value while
      // dark ones blended at the floor, so shadowed bounce read 1.2-1.3x the
      // path-traced reference (gi-arcade). DDGI likewise keeps hysteresis against
      // single noisy updates. Decreases stay immediate; direct-light increases are
      // immediate only during a lighting event (W8, below). The voxel waiting for its
      // confirmation is queued for the next frame's update (screen-visible bucket):
      // waiting for its regular refresh (10-25 frames) made the world lag and raised
      // the walking noise in the Sponza upper corridor by half.
      _ = response;
      let band = 3.0 * sqrt(max(statistics.y, 0.0)) + 0.1 * statistics.x + 1e-6;
      let outside = abs(target_luminance - statistics.x) > band;
      let side = select(2u, 1u, target_luminance > statistics.x);
      // W8: a direct-light increase is immediate only during a lighting event
      // (sun jump, light change): with the view-independent sun visibility, other
      // direct changes are sampling changes (a clip window moving past the voxel),
      // and they take the same two-update confirmation as the gather.
      let immediate = side == 2u || (frame.shadow.y != 0u && direct_luminance > statistics.x + band);
      let confirmed = outside && (immediate || pending == side);
      let next_pending = select(0u, side, outside && !confirmed);
      let change = select(0.0, saturate(abs(target_luminance - statistics.x) / band - 1.0), confirmed);
      let alpha = select(max(max(max(alpha_floor, 1.0 / f32(count)), age_weight * alpha_floor * 2.0), change), 1.0, first);
      let delta = target_luminance - statistics.x;
      let next_mean = select(statistics.x + delta / f32(count), target_luminance, first);
      // Stored variance is the population variance m2 / samples.
      let previous_m2 = statistics.y * f32(samples);
      let next_variance = select((previous_m2 + delta * (target_luminance - next_mean)) / f32(count), 0.0, first);
      for (var slot = 0u; slot < faces; slot++) {
        let previous = select(gi_rgb9e5_unpack(gi_world_voxels[base + GI_VOXEL_FACES + slot]) * gi_world.scale.y,
          vec3f(0.0), first);
        let value = mix(previous, target_faces[slot], alpha);
        gi_world_voxels[base + GI_VOXEL_FACES + slot] = gi_rgb9e5_pack(value / gi_world.scale.y);
      }
      gi_world_voxels[base + GI_VOXEL_HISTORY] = (epoch << 16u) | (select(next_pending, 0u, first) << 14u) | count;
      if (next_pending != 0u && !first) {
        let queued = atomicAdd(&gi_world_control[GI_CONTROL_VISIBLE_TAIL], 1u);
        atomicStore(&gi_world_control[gi_world.queues.z + queued % gi_world.queues.w], surface.voxel);
      }
      gi_world_voxels[base + GI_VOXEL_STATISTICS] = pack2x16float(vec2f(next_mean, max(next_variance, 0.0)));
      gi_world_voxels[base + GI_VOXEL_UPDATED] = frame.work.z;
      atomicAdd(&counters[select(1u, 0u, first)], 1u);
    }
  }
  workgroupBarrier();
  if (lane == 0u) {
    atomicAdd(&gi_world_control[GI_CONTROL_INITIALIZED], atomicLoad(&counters[0]));
    atomicAdd(&gi_world_control[GI_CONTROL_UPDATED], atomicLoad(&counters[1]));
    atomicAdd(&gi_world_control[GI_CONTROL_FAULT_UPDATES], atomicLoad(&counters[2]));
    atomicAdd(&gi_world_control[GI_CONTROL_SCHEDULED], atomicLoad(&counters[0]) + atomicLoad(&counters[1]));
  }
}
`;
}
