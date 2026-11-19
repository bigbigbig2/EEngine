import { GI_QUERY_ABI_WGSL } from "../render/gi/v3/GiQueryAbi.js";
import { GI_RADIANCE_TYPES_WGSL } from "../render/gi/v3/GiRadianceAbi.js";
import { LIGHT_DATABASE_READ_WGSL } from "../gpu/LightDatabase.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "./native_environment_sample.js";
import { atmosphereRuntimeWgsl } from "./atmosphere/runtime.js";
import { cloudBindingsWgsl, CLOUD_TRANSPORT_WGSL } from "./clouds.js";

// Solstice 7f12a9e7 MIT: voxel_light Lambert/cosine estimator and math.wgsl
// PCG/R2/Duff basis/cosine sampling. Notice: gi_voxel-LICENSE.txt.
export function giRadianceWgsl(physical: boolean, clouds: boolean): string {
  return /* wgsl */ `
${GI_QUERY_ABI_WGSL}
${GI_RADIANCE_TYPES_WGSL}
const PI: f32 = 3.141592653589793;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
${LIGHT_DATABASE_READ_WGSL}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${physical ? atmosphereRuntimeWgsl() : ""}
${clouds ? cloudBindingsWgsl(2, 8) + CLOUD_TRANSPORT_WGSL : ""}
struct GiCapturedLight {
  address: vec4u,
}
struct GiLightingParams {
  sun_direction: vec4f,
  sun_irradiance: vec4f,
  counts: vec4u,              // directional slots, point slots, spot slots, sun enabled
}
@group(0) @binding(0) var<uniform> frame: GiRadianceFrame;
@group(0) @binding(1) var<storage, read> geometry: array<u32>;
@group(0) @binding(2) var<storage, read> attributes: array<vec4u>;
@group(0) @binding(3) var<storage, read> fragments: array<vec4u>;
@group(0) @binding(4) var<storage, read> attachments: array<vec4u>;
@group(0) @binding(5) var<storage, read> assignments: array<vec4u>;
@group(0) @binding(6) var<storage, read> catalog: array<vec4u>;
@group(0) @binding(7) var<storage, read> identities: array<vec4u>;
@group(0) @binding(8) var<storage, read> active_ordinary: array<u32>;
@group(1) @binding(0) var<storage, read> previous: array<GiRadianceRecord>;
@group(1) @binding(1) var<storage, read_write> candidate: array<GiRadianceRecord>;
@group(1) @binding(2) var<storage, read_write> surfaces: array<GiRadianceSurface>;
@group(1) @binding(3) var<storage, read_write> rays: array<GiQueryInput>;
@group(1) @binding(4) var<storage, read> hits: array<GiQueryState>;
@group(1) @binding(5) var<storage, read_write> gathered: array<vec4f>;
@group(1) @binding(6) var<storage, read_write> direct: array<vec4f>;
@group(1) @binding(7) var<storage, read_write> control: array<atomic<u32>>;
@group(1) @binding(8) var<storage, read> scene_bounds: array<vec4f>;
@group(1) @binding(9) var<storage, read_write> publication: array<atomic<u32>>;
@group(1) @binding(10) var<storage, read> previous_publication: array<u32>;
@group(1) @binding(11) var<storage, read_write> schedule: array<atomic<u32>>;
@group(2) @binding(0) var<uniform> lighting: GiLightingParams;
@group(2) @binding(1) var<storage, read> lights: array<u32>;
@group(2) @binding(2) var environment_map: texture_2d<f32>;
@group(2) @binding(40) var<storage, read> light_indices: array<vec4u>;
${
  physical
    ? `@group(2) @binding(3) var<uniform> atmosphere: PhysicalEnvironmentParameters;
@group(2) @binding(4) var transmittance: texture_2d<f32>;
@group(2) @binding(5) var scattering: texture_3d<f32>;
@group(2) @binding(6) var higher_order: texture_3d<f32>;
@group(2) @binding(7) var atmosphere_sampler: sampler;`
    : ""
}
@group(3) @binding(0) var<uniform> hit_domain: vec4u; // window, kind, attachment base, capacity
@group(3) @binding(1) var<storage, read> hit_radiance: array<GiRadianceRecord>;
@group(3) @binding(2) var<storage, read> hit_geometry: array<u32>;
@group(3) @binding(3) var<storage, read> hit_fragments: array<vec4u>;

fn gi_decode_normal(word: u32) -> vec3f {
  let e = unpack2x16snorm(word);
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    n = vec3f((vec2f(1.0) - abs(n.yx)) * select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0)), n.z);
  }
  return normalize(n);
}
fn gi_pcg(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
fn gi_unit(v: u32) -> f32 { return f32(gi_pcg(v) >> 8u) / 16777216.0; }
fn gi_cosine(n: vec3f, index: u32, seed: u32) -> vec3f {
  let u = fract(vec2f(gi_unit(seed), gi_unit(seed + 5u)) + f32(index) * vec2f(0.7548776662, 0.5698402910));
  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let basis = mat3x3f(vec3f(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x),
    vec3f(b, sign_z + n.y * n.y * a, -n.y), n);
  let r = sqrt(u.x);
  let phi = 2.0 * PI * u.y;
  return basis * vec3f(r * cos(phi), r * sin(phi), sqrt(max(0.0, 1.0 - u.x)));
}
fn gi_environment(position: vec3f, direction: vec3f) -> vec3f {
  ${
    physical
      ? `let planet = atmosphere_world_to_planet(position, atmosphere.world_to_unit);
  var value = atmosphere_sky(planet, direction, normalize(atmosphere.sun_direction_world),
    transmittance, scattering, higher_order, atmosphere_sampler) * atmosphere.sky_luminance_scale;
  ${
    clouds
      ? `let start = cloud_planet(position, cloud_parameters);
  let intervals = cloud_intervals(start, direction, 200000.0, cloud_parameters);
  if (intervals.count > 0u) {
    let end = intervals.ranges[intervals.count - 1u].y;
    let optics = cloud_segment_footprint(start, direction, end, 2.0 / 128.0,
      transmittance, scattering, higher_order, atmosphere_sampler);
    let remaining = atmosphere_sky((start + direction * end) * 0.001, direction,
      normalize(atmosphere.sun_direction_world), transmittance, scattering, higher_order, atmosphere_sampler);
    value = (optics.luminance + optics.transmittance * remaining) * atmosphere.sky_luminance_scale;
  }`
      : ""
  }
  return value;`
      : "return sample_native_environment_mip(environment_map, direction, 0u);"
  }
}
fn gi_ray(surface: GiRadianceSurface, direction: vec3f, maximum: f32) -> GiQueryInput {
  let position = gi_query_offset(surface.position.xyz, surface.geometric.xyz, direction, vec3f(surface.position.w));
  let self_t = length(position - surface.position.xyz) * 4.0 + surface.position.w * 4.0;
  let low = scene_bounds[0];
  let high = scene_bounds[1];
  var distance = maximum;
  if (low.w != 0.0 && all(low.xyz <= high.xyz)) {
    distance = min(distance, length(high.xyz - low.xyz) + length(position - low.xyz) + 1.0);
  }
  return GiQueryInput(vec4f(position, 0.0), vec4f(direction, distance), surface.instance_identity,
    surface.geometry_identity, vec4u(u32(surface.shading.w), bitcast<u32>(self_t), 1u, 0u));
}
fn gi_scheduled_slot(local: u32) -> u32 {
  let rank = frame.range.x + local;
  if (rank >= frame.range.z) {
    return GI_INVALID;
  }
  let cold = atomicLoad(&schedule[0]);
  let urgent = atomicLoad(&schedule[1]);
  let regular = atomicLoad(&schedule[2]);
  if (rank >= cold + urgent + regular) {
    return GI_INVALID;
  }
  if (rank < cold) {
    return atomicLoad(&schedule[4u + rank]);
  }
  if (rank - cold < urgent) {
    return atomicLoad(&schedule[4u + frame.range.z + rank - cold]);
  }
  return atomicLoad(&schedule[4u + frame.range.z * 2u + rank - cold - urgent]);
}

fn gi_surface_fragment(slot: u32) -> u32 {
  if (geometry[4] == 0u) {
    return GI_INVALID;
  }
  if (frame.domain.x == 0u) {
    let cell = 32u + slot * 8u;
    if (geometry[cell] == 1u && geometry[cell + 6u] == 1u) {
      return geometry[cell + 3u];
    }
  } else if (frame.domain.y + slot < geometry[2]) {
    let state = attachments[slot * 6u + 4u];
    if (state.x != 0u) {
      return state.w;
    }
  }
  return GI_INVALID;
}

@compute @workgroup_size(64)
fn schedule_surfaces(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.range.z) {
    return;
  }
  var slot = id.x;
  if (frame.domain.x == 0u) {
    slot = active_ordinary[id.x + 1u];
  }
  let record = previous[slot];
  var bucket = 2u;
  let variance = record.m2 / f32(max(record.samples, 1u));
  if (record.initialized == 0u || record.epoch != frame.range.w) {
    bucket = 0u;
  }
  else if (frame.update.x - record.updated >= u32(frame.policy.w) || variance > record.mean * record.mean * 0.01) {
    bucket = 1u;
  }
  let rank = atomicAdd(&schedule[bucket], 1u);
  atomicStore(&schedule[4u + frame.range.z * bucket + rank], slot);
}
@compute @workgroup_size(64)
fn prepare(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.range.y) {
    return;
  }
  let slot = gi_scheduled_slot(id.x);
  var surface: GiRadianceSurface;
  gathered[id.x] = vec4f(0.0);
  direct[id.x] = vec4f(0.0);
  if (slot >= arrayLength(&previous) || geometry[4] == 0u) {
    surfaces[id.x] = surface;
    return;
  }
  if (frame.update.y == 0u && previous[slot].initialized != 0u && previous[slot].epoch == frame.range.w) {
    surfaces[id.x] = surface;
    return;
  }
  let fragment = gi_surface_fragment(slot);
  if (fragment == GI_INVALID || fragment >= geometry[1]) {
    surfaces[id.x] = surface;
    return;
  }
  var side = 0u;
  if (frame.domain.x != 0u) {
    side = attachments[slot * 6u + 2u].w;
  }
  let locator = fragments[fragment * 2u];
  let assignment = assignments[locator.x / 128u];
  let base = frame.domain.z * 4u + fragment * 3u;
  let material = attributes[base];
  let p = attributes[base + 1u];
  let basis = attributes[base + 2u];
  let fragment_numeric = fragments[fragment * 2u + 1u];
  let face_sign = select(1.0, -1.0, side == 1u);
  surface.position = vec4f(bitcast<vec3f>(p.xyz), max(bitcast<f32>(basis.y) * 0.000001, 0.0000001));
  surface.geometric = vec4f(gi_decode_normal(p.w) * face_sign, 1.0);
  surface.shading = vec4f(gi_decode_normal(basis.x) * face_sign, f32(side));
  surface.rho = vec4f(unpack2x16float(material.x), unpack2x16float(material.y).x, 0.0);
  // This is a finite footprint sample, not exact radiance at arbitrary hit bary.
  // Small/sliver fragments and tilted shading bases explicitly reduce confidence.
  let footprint_confidence = min(1.0, max(0.0, bitcast<f32>(fragment_numeric.z)) * 2.0) *
    max(0.0, dot(surface.geometric.xyz, surface.shading.xyz));
  surface.emission = vec4f(unpack2x16float(material.y).y, unpack2x16float(material.z), footprint_confidence);
  surface.instance_identity = identities[assignment.x];
  surface.geometry_identity = vec4u(catalog[4u + assignment.y * 4u].xyz, locator.y);
  if (!gi_query_finite(surface.position.xyz) || !gi_query_finite(surface.geometric.xyz) ||
      !gi_query_finite(surface.shading.xyz)) { atomicOr(&control[0], 1u); surface.geometric.w = 0.0; }
  surfaces[id.x] = surface;
}
@compute @workgroup_size(1)
fn publish() {
  if (atomicLoad(&control[0]) != 0u) {
    atomicOr(&publication[0], atomicLoad(&control[0]));
  }
  atomicStore(&publication[1], frame.range.w);
}
@compute @workgroup_size(64)
fn gather_rays(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.range.y * 3u) {
    return;
  }
  let local = id.x / 3u;
  let surface = surfaces[local];
  var ray = GiQueryInput(vec4f(0.0), vec4f(0.0, 0.0, 1.0, 0.0), vec4u(0u), vec4u(0u), vec4u(0u, 0u, 0u, 1u));
  if (surface.geometric.w != 0.0) {
    let direction = gi_cosine(surface.shading.xyz, frame.domain.w * 3u + id.x % 3u,
      (frame.range.x + local) * 7u + frame.update.w * 17u + frame.domain.y);
    ray = gi_ray(surface, direction, frame.policy.z);
    // Directions below the real geometric side contribute zero, never the other side.
    if (dot(direction, surface.geometric.xyz) <= 0.0) {
      ray.direction.w = 0.0;
      ray.self_hit.w = 1u;
    }
    atomicAdd(&control[4], 1u);
  }
  rays[id.x] = ray;
}
fn gi_light_incident(index: u32, p: vec3f) -> GpuPrimitiveTypeTable {
  var incident: GpuPrimitiveTypeTable;
  incident.direction = vec3f(0.0, 0.0, 1.0);
  if (index == 0u) {
    if (lighting.counts.w != 0u) {
      incident.direction = lighting.sun_direction.xyz;
      incident.color = ${physical ? "atmosphere_sun_irradiance(p, atmosphere, transmittance, atmosphere_sampler)" : "lighting.sun_irradiance.xyz"};
      ${clouds ? "incident.color *= cloud_solar_world(p);" : ""}
      incident.distance = frame.policy.z;
    }
    return incident;
  }
  let address = light_indices[index - 1u];
  let slot = address.y;
  if (address.x == 0u) {
    let mask = directional_lights_iteration_mask(&lights);
    if ((mask & (1u << slot)) != 0u) {
      incident = get_directional_light_info_by_index(&lights, slot);
    }
    incident.distance = frame.policy.z;
    return incident;
  }
  if (address.x == 1u) {
    let page = point_lights_page_address(&lights, slot / POINT_LIGHTS_ELEMENTS_PER_PAGE);
    if (page != GI_INVALID && (point_lights_page_bitmap_word(&lights, page, (slot % POINT_LIGHTS_ELEMENTS_PER_PAGE) / 32u) & (1u << (slot & 31u))) != 0u) {
      return get_point_light_info_by_index(&lights, slot, p);
    }
    return incident;
  }
  let page = spot_lights_page_address(&lights, slot / SPOT_LIGHTS_ELEMENTS_PER_PAGE);
  if (page != GI_INVALID && (spot_lights_page_bitmap_word(&lights, page, (slot % SPOT_LIGHTS_ELEMENTS_PER_PAGE) / 32u) & (1u << (slot & 31u))) != 0u) {
    return get_spot_light_info_by_index(&lights, slot, p);
  }
  return incident;
}
@compute @workgroup_size(64)
fn shadow_rays(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.range.y) {
    return;
  }
  let surface = surfaces[id.x];
  var contribution = vec3f(0.0);
  var ray = GiQueryInput(vec4f(0.0), vec4f(0.0, 0.0, 1.0, 0.0), vec4u(0u), vec4u(0u), vec4u(0u, 0u, 0u, 1u));
  if (surface.geometric.w != 0.0) {
    let incident = gi_light_incident(frame.update.z, surface.position.xyz);
    let cosine = max(0.0, dot(surface.shading.xyz, incident.direction));
    if (cosine > 0.0 && dot(surface.geometric.xyz, incident.direction) > 0.0 && any(incident.color > vec3f(0.0)) && incident.distance > 0.0) {
      ray = gi_ray(surface, incident.direction, incident.distance);
      // End before the emitting sphere; the source itself is not an occluder.
      ray.direction.w = max(0.0, min(ray.direction.w, incident.distance - length(ray.origin.xyz - surface.position.xyz)));
      if (ray.direction.w == 0.0) {
        ray.self_hit.w = 1u;
      }
      contribution = incident.color * (cosine / PI);
      atomicAdd(&control[5], 1u);
    }
  }
  rays[id.x] = ray;
  gathered[id.x] = vec4f(contribution, 0.0);
}
@compute @workgroup_size(64)
fn shadow_resolve(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.range.y) {
    return;
  }
  var value = direct[id.x];
  if (hits[id.x].ray.direction.w > 0.0) {
    let status = hits[id.x].result.x;
    if (status == GI_MISS) {
      value = vec4f(value.xyz + gathered[id.x].xyz, value.w);
    }
    else if (status != GI_VOXEL_HIT && status != GI_EXACT_HIT) {
      value.w = 1.0;
    }
  }
  direct[id.x] = value;
}
@compute @workgroup_size(64)
fn clear_gather(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.range.y * 3u) {
    return;
  }
  let hit = hits[id.x];
  var value = vec4f(0.0);
  if (surfaces[id.x / 3u].geometric.w != 0.0 && hit.ray.direction.w > 0.0) {
    if (previous_publication[0] != 0u) {
      value.w = 1.0;
    }
    else if (hit.result.x == GI_MISS) {
      value = vec4f(gi_environment(hit.ray.origin.xyz, hit.ray.direction.xyz), 0.0);
    } else {
      value.w = 1.0;
    }
  }
  gathered[id.x] = value;
}
@compute @workgroup_size(64)
fn gather_hits(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.range.y * 3u) {
    return;
  }
  let hit = hits[id.x];
  if (hit.cursor.y != hit_domain.x || hit.ray.direction.w == 0.0) {
    return;
  }
  var slot = GI_INVALID;
  if (hit_domain.y == 0u && hit.result.x == GI_VOXEL_HIT) {
    slot = hit.cursor.z;
  }
  if (hit_domain.y == 1u && hit.result.x == GI_EXACT_HIT && hit.result.z >= hit_domain.z && hit.result.z - hit_domain.z < hit_domain.w) {
    slot = hit.result.z - hit_domain.z;
  }
  if (slot == GI_INVALID) {
    return;
  }
  let record = hit_radiance[slot];
  if (previous_publication[0] == 0u && record.initialized != 0u && record.epoch == frame.range.w && hit_geometry[4] != 0u) {
    let value = gi_radiance_unpack(record, frame.policy.y);
    if (!gi_query_finite(value) || any(value < vec3f(0.0))) {
      atomicOr(&control[0], 2u);
      return;
    }
    gathered[id.x] = vec4f(value, 0.0);
  }
}
@compute @workgroup_size(64)
fn update(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.range.y) {
    return;
  }
  let slot = gi_scheduled_slot(id.x);
  if (slot >= arrayLength(&previous)) {
    return;
  }
  // This geometry capture is immutable. Empty slots stay zero in both roles
  // and every scheduled slot writes exactly once, even for a rejected update.
  let prior = previous[slot];
  if (surfaces[id.x].geometric.w == 0.0) {
    candidate[slot] = prior;
    return;
  }
  let surface = surfaces[id.x];
  var old = prior;
  if (old.epoch != frame.range.w) {
    old = GiRadianceRecord(vec2u(0u), frame.range.w, 0u, 0.0, 0.0, 0u, 0u);
  }
  var valid = direct[id.x].w == 0.0;
  var indirect = vec3f(0.0);
  if (frame.update.y != 0u && old.initialized != 0u) {
    for (var r = 0u; r < 3u; r++) {
      let sample = gathered[id.x * 3u + r];
      valid = valid && sample.w == 0.0;
      indirect += sample.xyz / 3.0;
    }
  }
  let target_value = surface.emission.xyz + surface.rho.xyz * (direct[id.x].xyz + indirect);
  if (!gi_radiance_encodable(target_value, frame.policy.y)) {
    atomicOr(&control[0], 2u);
    valid = false;
  }
  if (!valid) {
    atomicAdd(&control[3], 1u);
    candidate[slot] = old;
    return;
  }
  let first = old.initialized == 0u || frame.update.y == 0u;
  let count = select(old.samples + 1u, 0u, first);
  if (count == 0xffffffffu) {
    atomicOr(&control[0], 4u);
    candidate[slot] = prior;
    return;
  }
  let variance = old.m2 / f32(max(old.samples, 1u));
  let response = variance / max(old.mean * old.mean + variance, 0.00000001);
  let age = frame.update.x - old.updated;
  let age_weight = min(1.0, f32(age) / max(frame.policy.w, 1.0));
  let alpha = select(max(max(frame.policy.x, 1.0 / f32(max(count, 1u))), max(response, age_weight * frame.policy.x)), 1.0, first);
  let value = mix(gi_radiance_unpack(old, frame.policy.y), target_value, alpha);
  let luminance = gi_radiance_luminance(target_value);
  let delta = luminance - old.mean;
  let mean = select(old.mean + delta / f32(max(count, 1u)), luminance, first);
  let m2 = select(old.m2 + delta * (luminance - mean), 0.0, first);
  if (!gi_radiance_encodable(value, frame.policy.y) || !gi_query_finite(vec3f(mean, m2, 0.0))) {
    atomicOr(&control[0], 2u);
    candidate[slot] = prior;
    return;
  }
  candidate[slot] = GiRadianceRecord(gi_radiance_pack(value, f32(count) / (f32(count) + 8.0) * surface.emission.w, frame.policy.y),
    frame.range.w, count, mean, m2, frame.update.x, 1u);
  atomicAdd(&control[1u + select(1u, 0u, first)], 1u);
  atomicMax(&control[6], frame.update.x - old.updated);
}
`;
}
