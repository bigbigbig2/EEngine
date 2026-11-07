import { cloudBindingsWgsl } from "./clouds.js";
import { surfelGiPoolWgsl, type SurfelGiPoolLayout } from "../render/gi/surfel/SurfelGiPool.js";
import { worldRayInlineWgsl } from "./world_ray_inline.js";
import { SURFEL_SAMPLING_WGSL } from "./surfel_sampling.js";
import { SURFEL_MSME_WGSL } from "./surfel_msme.js";
import { SURFEL_RADIAL_DEPTH_WGSL } from "./surfel_radial_depth.js";
import { SURFEL_GRID_MATH_WGSL } from "./surfel_grid.js";
import { surfelLookupWgsl } from "./surfel_lookup.js";
import { VIRTUAL_TEXTURE_FEEDBACK_WGSL } from "./virtual_texture.js";
import { atmosphereRuntimeWgsl } from "./atmosphere/runtime.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "./native_environment_sample.js";

export function surfelIntegrateWgsl(
  pool: SurfelGiPoolLayout,
  cascades: number,
  materialSource: string,
  virtualTextures: boolean,
  physical = false,
  diagnostics = true,
  clouds = false,
): string {
  // Same donor math, different address space. Dynamic indexing a 72-float
  // function array can spill each lane's guiding state to device memory.
  // Thirty-two disjoint workgroup records use 9216B, within the 16KiB baseline.
  const sampling = SURFEL_SAMPLING_WGSL.replaceAll(
    "ptr<function, SurfelGuiding>",
    "ptr<workgroup, SurfelGuiding>",
  );
  return /* wgsl */ `
${surfelGiPoolWgsl(pool)}
@group(1) @binding(1) var<storage, read> surfel_grid: array<u32>;
struct SurfelIntegrateFrame {
  camera: vec4f,
  origin: vec4f,
  sun_direction: vec4f,
  sun_irradiance: vec4f,
  occlusion: vec4f,
  scales: vec4f,
  previous_parity: u32,
  parity: u32,
  frame: u32,
  base_samples: u32,
}
@group(1) @binding(3) var<uniform> integrate_frame: SurfelIntegrateFrame;
@group(2) @binding(2) var surfel_blue_noise: texture_2d<f32>;
@group(2) @binding(3) var surfel_environment: texture_2d<f32>;
@group(2) @binding(4) var surfel_environment_sampler: sampler;
${
  physical
    ? `@group(2) @binding(5) var<uniform> surfel_physical: PhysicalEnvironmentParameters;
@group(2) @binding(6) var surfel_transmittance: texture_2d<f32>;
@group(2) @binding(7) var surfel_atmosphere_sampler: sampler;
${atmosphereRuntimeWgsl()}
${clouds ? cloudBindingsWgsl(2, 8, true) : ""}`
    : ""
}
fn native_material_constant(base: u32, slot: u32) -> f32 {
  return bitcast<f32>(world_ray_directory[world_ray_directory[4] + base + slot]);
}
fn surfel_material_route(slot: u32) -> vec4u {
  if (slot >= world_ray_directory[6]) {
    return vec4u(0u);
  }
  let at = world_ray_directory[5] + slot * 4u;
  return vec4u(world_ray_directory[at], world_ray_directory[at + 1u], world_ray_directory[at + 2u],
               world_ray_directory[at + 3u]);
}
${virtualTextures ? VIRTUAL_TEXTURE_FEEDBACK_WGSL : ""}
${materialSource}
${worldRayInlineWgsl(true, 32)}
${sampling}
var<workgroup> surfel_guiding_workgroup: array<SurfelGuiding, 32>;
${SURFEL_MSME_WGSL}
${SURFEL_RADIAL_DEPTH_WGSL}
${SURFEL_GRID_MATH_WGSL}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
fn surfel_radial_enabled() -> bool {
  return integrate_frame.origin.w != 0.0;
}
${surfelLookupWgsl(cascades)}
fn surfel_environment_radiance(direction: vec3f) -> vec3f {
  let lod = clamp(integrate_frame.scales.w, 0.0, f32(textureNumLevels(surfel_environment) - 1u));
  let lower = u32(floor(lod));
  let hdr = mix(sample_native_environment_mip(surfel_environment, direction, lower),
                sample_native_environment_mip(surfel_environment, direction,
                                              min(lower + 1u, textureNumLevels(surfel_environment) - 1u)),
                fract(lod));
  let luminance = dot(hdr, vec3f(0.2126, 0.7152, 0.0722));
  if (luminance <= 5.0) {
    return hdr * integrate_frame.scales.x;
  }
  let compressed = 5.0 + 10.0 * (1.0 - exp(-(luminance - 5.0) / 10.0));
  return hdr * (compressed / luminance) * integrate_frame.scales.x;
}
@compute @workgroup_size(32)
fn surfel_integrate(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (id.x >= atomicLoad(&surfel_control[1]) || atomicLoad(&surfel_control[8]) != 0u) {
    return;
  }
  let slot = surfel_word(SURFEL_ACTIVE[integrate_frame.parity] + id.x);
  let previous = SURFEL_MOMENTS[integrate_frame.previous_parity] + slot * 12u;
  let next = SURFEL_MOMENTS[integrate_frame.parity] + slot * 12u;
  let old_depth = SURFEL_RADIAL[integrate_frame.previous_parity] + slot * 64u;
  let new_depth = SURFEL_RADIAL[integrate_frame.parity] + slot * 64u;
  let guiding = &surfel_guiding_workgroup[lane];
  var depth: SurfelRadialTile;
  for (var i = 0u; i < 72u; i++) {
    (*guiding)[i] = surfel_float(SURFEL_GUIDING + slot * 72u + i);
  }
  for (var i = 0u; i < 16u; i++) {
    depth[i] = surfel_vec4(old_depth + i * 4u);
  }
  let mean_count = surfel_vec4(previous);
  var state = MSMEData(mean_count.xyz, surfel_vec3(previous + 4u), surfel_float(previous + 7u),
                       surfel_vec3(previous + 8u), surfel_float(previous + 11u));
  let state_valid = surfel_msme_valid(state);
  var cache_valid = state_valid && surfel_msme_finite3(vec3f(mean_count.w, 0.0, 0.0)) && mean_count.w >= 0.0;
  for (var i = 0u; i < 72u; i++) {
    cache_valid = cache_valid && surfel_msme_finite3(vec3f((*guiding)[i], 0.0, 0.0)) && (*guiding)[i] >= 0.0;
  }
  for (var i = 0u; i < 16u; i++) {
    cache_valid = cache_valid && surfel_msme_finite3(depth[i].xyz) &&
                  surfel_msme_finite3(vec3f(depth[i].w, 0.0, 0.0)) && all(depth[i] >= vec4f(0.0));
  }
  if (!cache_valid) {
    // EXTENSION: corrupt state starts a fresh cohort; never perpetuate NaN/Inf
    // or mutate the previous transport publication read by other invocations.
    surfel_store_vec4(next, vec4f(0.0, 0.0, 0.0, 1.0));
    surfel_store_vec4(next + 4u, vec4f(0.0, 0.0, 0.0, 1.0));
    surfel_store_vec4(next + 8u, vec4f(1.0));
    for (var i = 0u; i < 72u; i++) {
      surfel_store(SURFEL_GUIDING + slot * 72u + i, 0u);
    }
    for (var i = 0u; i < 64u; i++) {
      surfel_store(new_depth + i, 0u);
    }
    atomicAdd(&surfel_control[25], 1u);
    return;
  }
  let basis = getTangentBasis(surfel_normal(slot));
  let birth_age = integrate_frame.frame - surfel_word(SURFEL_SPATIAL + slot * 8u + 3u);
  let radius = surfel_radius(surfel_position(slot), integrate_frame.camera.xyz);
  let epsilon = radius_based_epsilon(radius);
  let ray_origin = surfel_position(slot) + basis[2] * epsilon;
  var mass = slgGetTotalMass(guiding);
  let probability = surfel_guiding_probability(birth_age, mass) * integrate_frame.camera.w / 0.9;
  let sample_count =
      surfel_sample_count(birth_age, clamp(state.inconsistency, 0.0, 10.0), integrate_frame.base_samples);
  var total = vec3f(0.0);
  var samples = 0u;
  var complete = state_valid;
  if (((slot ^ integrate_frame.frame) & 3u) == 0u) {
    let bin = (integrate_frame.frame + slot * 13u) % 16u;
    let noise = textureLoad(surfel_blue_noise, surfel_noise_coord(slot, integrate_frame.frame, 0u), 0);
    let uv = (vec2f(f32(bin % 4u), f32(bin / 4u)) + noise.xy) / 4.0;
    let local = hemiOctSquareDecode(uv);
    let probe = worldRayClosest(WorldRay(ray_origin, 0.0, basis * local, 3.402823466e38), id.x, false);
    ${diagnostics ? "atomicAdd(&surfel_control[21], 1u);" : ""}
    if (probe.status <= 1u) {
      update_surfel_depth2(
          &depth, uv, select(2.0 * radius, min(probe.distance, 2.0 * radius), probe.status == 0u), local);
    } else {
      complete = false;
    }
  }
  for (var sample = 0u; sample < sample_count; sample++) {
    let noise =
        textureLoad(surfel_blue_noise, surfel_noise_coord(slot, integrate_frame.frame * 64u + sample, 1u), 0);
    let sampled = sampleGuidedDirection(guiding, mass, probability, noise);
    let cosine = max(0.0, sampled.dirLocal.z);
    let pdf = (1.0 - probability) * cosine / PI + probability * pdfSLG(guiding, sampled.uv, mass);
    if (pdf <= 1e-6 || cosine <= 0.0) {
      continue;
    }
    let direction = basis * sampled.dirLocal;
    let ray = WorldRay(ray_origin, 0.0, direction, 3.402823466e38);
    let hit = worldRayClosest(ray, id.x, false);
    ${diagnostics ? "atomicAdd(&surfel_control[20], 1u); atomicAdd(&surfel_control[24], world_ray_nodes_visited);" : ""}
    var radiance = vec3f(0.0);
    if (hit.status > 1u) {
      complete = false;
      continue;
    }
    update_surfel_depth2(&depth, sampled.uv,
                         select(2.0 * radius, min(hit.distance, 2.0 * radius), hit.status == 0u),
                         sampled.dirLocal);
    if (hit.status == 0u) {
      ${diagnostics ? "atomicAdd(&surfel_control[23], 1u);" : ""}
      let point = worldRayMaterialHit(ray, hit);
      let route = surfel_material_route(hit.descriptor_page_material_flags.z);
      if (!world_ray_material_valid || route.w == 0u) {
        complete = false;
        continue;
      }
      var albedo = clamp(world_ray_material(route, point), vec3f(0.0), vec3f(1.0));
      let albedo_luminance = max(1e-4, dot(albedo, vec3f(0.2126, 0.7152, 0.0722)));
      let boosted_luminance = 1.0 - pow(1.0 - albedo_luminance, max(0.0, integrate_frame.sun_irradiance.w));
      albedo = clamp(albedo * (boosted_luminance / albedo_luminance), vec3f(0.0), vec3f(1.0));
      let n_dot_l = max(0.0, dot(point.normal, integrate_frame.sun_direction.xyz));
      if (n_dot_l > 0.0 && integrate_frame.scales.y > 0.0) {
        let shadow = worldRayClosest(WorldRay(point.position + point.normal * epsilon, 0.0,
                                              integrate_frame.sun_direction.xyz, 3.402823466e38),
                                     id.x, true);
        ${diagnostics ? "atomicAdd(&surfel_control[22], 1u); atomicAdd(&surfel_control[24], world_ray_nodes_visited);" : ""}
        if (shadow.status > 1u) {
          complete = false;
        } else if (shadow.status == 1u) {
          let incident = ${physical ? "atmosphere_sun_irradiance(point.position, surfel_physical, surfel_transmittance, surfel_atmosphere_sampler)" : "integrate_frame.sun_irradiance.xyz"};
          radiance += incident * ${clouds ? "cloud_solar_world(point.position) * " : ""}albedo * n_dot_l / PI * integrate_frame.scales.y;
        }
      }
      // Donor lookup also pays importance to the previous cache. Keep that
      // lifecycle effect even when the indirect radiance scale is zero.
      radiance += surfel_lookup(point.position, point.normal, integrate_frame.camera.xyz,
                                integrate_frame.origin.xyz, integrate_frame.previous_parity,
                                integrate_frame.frame, false, integrate_frame.occlusion)
                      .xyz *
                  albedo * integrate_frame.scales.z;
    } else {
      ${diagnostics ? "atomicAdd(&surfel_control[26], 1u);" : ""}
      radiance = surfel_environment_radiance(direction);
    }
    if (!surfel_msme_finite3(radiance)) {
      complete = false;
      continue;
    }
    total += radiance * (cosine / PI) / pdf;
    mass += slgUpdateFromSample(guiding, sampled.uv, dot(radiance, vec3f(0.2126, 0.7152, 0.0722)) * cosine);
    samples++;
  }
  if (complete && samples > 0u && surfel_msme_finite3(total)) {
    state = surfel_msme_update(total / f32(samples), state, mean_count.w, f32(samples));
    complete = surfel_msme_valid(state);
  }
  for (var i = 0u; i < 72u; i++) {
    complete = complete && surfel_msme_finite3(vec3f((*guiding)[i], 0.0, 0.0));
  }
  for (var i = 0u; i < 16u; i++) {
    complete =
        complete && surfel_msme_finite3(depth[i].xyz) && surfel_msme_finite3(vec3f(depth[i].w, 0.0, 0.0));
  }
  if (complete) {
    surfel_store_vec4(next,
                      vec4f(state.mean, select(mean_count.w, min(200.0, mean_count.w + 1.0), samples > 0u)));
    surfel_store_vec4(next + 4u, vec4f(state.shortMean, state.vbbr));
    surfel_store_vec4(next + 8u, vec4f(state.variance, state.inconsistency));
    for (var i = 0u; i < 72u; i++) {
      surfel_store_float(SURFEL_GUIDING + slot * 72u + i, (*guiding)[i]);
    }
    for (var i = 0u; i < 16u; i++) {
      surfel_store_vec4(new_depth + i * 4u, depth[i]);
    }
  } else {
    for (var i = 0u; i < 12u; i++) {
      surfel_store(next + i, surfel_word(previous + i));
    }
    for (var i = 0u; i < 64u; i++) {
      surfel_store(new_depth + i, surfel_word(old_depth + i));
    }
    atomicAdd(&surfel_control[25], 1u);
  }
}
`;
}
