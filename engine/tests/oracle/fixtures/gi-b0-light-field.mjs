import { GI_B0_TRACE, giB0SparseTraceWgsl } from "./gi-b0-sparse-trace.mjs";

export const GI_B0_FIELD = Object.freeze({
  maxProbes: 8,
  raysPerProbe: 1024,
  skyRaysPerHit: 4,
  maxVisibilityQueries: 8 * 1024 * 5,
  maxMaterialId: 255,
  maxPixels: 4096,
  maxBytes: 4 * 1024 ** 2,
  rayLimit: 12,
  probeGuard: 0.003,
  directionCount: 6,
  fieldWords: 76,
  surfaceWords: 8,
  viewWords: 12,
  lightWords: 12,
  maxLinks: 1024,
  maxLinkDistance: 2.5,
  linkSteps: 32,
  linkRefinements: 4,
});

const B = GI_B0_FIELD;
const T = GI_B0_TRACE;

export function giB0LightingWgsl() {
  return giB0SparseTraceWgsl(/* wgsl */ `
struct Material {
  diffuse_present: vec4f,
  emission: vec4f,
}
struct Lighting {
  sky: vec4f,
  sun_direction: vec4f,
  sun_irradiance: vec4f,
}
struct LitRay {
  radiance_valid: vec4f,
  visibility_work: vec4u,
}
@group(0) @binding(5) var<storage, read> materials: array<Material>;
@group(0) @binding(6) var<storage, read_write> lit: array<LitRay>;
@group(0) @binding(7) var<uniform> light: Lighting;

fn visible_from(origin: vec3f, direction: vec3f, flags: u32) -> u32 {
  let query = Ray(vec4f(origin, ${B.rayLimit}.0), vec4f(direction, 0.0),
    vec4u(${T.maxSteps}u, ${T.maxRefinements}u, flags | ${T.flags.sky}u, 0u));
  return trace(query).classification.x;
}

fn sky_direction(normal: vec3f, index: u32, lane: u32) -> vec3f {
  let tangent = normalize(cross(select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(normal.x) > 0.5), normal));
  let bitangent = cross(normal, tangent);
  let radial = (f32(index) + 0.5) / ${B.skyRaysPerHit}.0;
  let phase = (f32(index) / ${B.skyRaysPerHit}.0 + f32(lane % 257u) * 0.61803399) * 6.28318531;
  return sqrt(radial) * (cos(phase) * tangent + sin(phase) * bitangent) + sqrt(1.0 - radial) * normal;
}

@compute @workgroup_size(${T.workgroupSize})
fn shade_hits(@builtin(global_invocation_id) invocation: vec3u) {
  let lane = invocation.x;
  if (lane >= arrayLength(&rays)) {
    return;
  }
  let primary = results[lane];
  let classification = primary.classification.x;
  let surface = primary.classification.z;
  var result = LitRay(vec4f(0.0), vec4u(0u));
  if (classification == STATUS_ESCAPE) {
    result = LitRay(vec4f(light.sky.rgb, 1.0), vec4u(1u, 1u, 0u, 0u));
  } else if (classification == STATUS_HIT) {
    result.visibility_work.y = 1u;
    if (primary.classification.w == 0u) {
      result.radiance_valid.a = 1.0;
    } else if (surface < arrayLength(&materials) && materials[surface].diffuse_present.a > 0.0) {
      let material = materials[surface];
      let primary_ray = rays[lane];
      let normal = primary.distance_normal.yzw;
      let position = primary_ray.origin_limit.xyz + primary_ray.direction.xyz * primary.distance_normal.x + normal * ${B.probeGuard};
      var irradiance_over_pi = vec3f(0.0);
      var complete = true;
      if (any(material.diffuse_present.rgb > vec3f(0.0))) {
        let cosine = max(0.0, dot(normal, light.sun_direction.xyz));
        if (cosine > 0.0 && any(light.sun_irradiance.rgb > vec3f(0.0))) {
          let sun = visible_from(position, light.sun_direction.xyz, primary_ray.budget.z);
          result.visibility_work.z++;
          complete = complete && (sun == STATUS_HIT || sun == STATUS_ESCAPE);
          if (sun == STATUS_ESCAPE) {
            irradiance_over_pi += light.sun_irradiance.rgb * (cosine / 3.14159265);
          }
        }
        if (any(light.sky.rgb > vec3f(0.0))) {
          for (var index = 0u; index < ${B.skyRaysPerHit}u; index++) {
            let sky = visible_from(position, sky_direction(normal, index, lane), primary_ray.budget.z);
            result.visibility_work.z++;
            complete = complete && (sky == STATUS_HIT || sky == STATUS_ESCAPE);
            if (sky == STATUS_ESCAPE) {
              irradiance_over_pi += light.sky.rgb / ${B.skyRaysPerHit}.0;
            }
          }
        }
      }
      result.radiance_valid = vec4f(material.emission.rgb + material.diffuse_present.rgb * irradiance_over_pi, select(0.0, 1.0, complete));
    }
  }
  lit[lane] = result;
}
`);
}

const FIELD_TYPES = /* wgsl */ `
const DIRECTIONS = ${B.directionCount}u;
const NORMALS = array<vec3f, DIRECTIONS>(vec3f(1,0,0), vec3f(-1,0,0), vec3f(0,1,0), vec3f(0,-1,0), vec3f(0,0,1), vec3f(0,0,-1));
struct Probe {
  irradiance: array<vec4f, DIRECTIONS>,
  visibility: array<vec4f, DIRECTIONS>,
  distance_range: array<vec4f, DIRECTIONS>,
  position_epoch: vec4f,
}
struct Surface { position_key: vec4f, normal_weight: vec4f, }
struct Pixel { diffuse: vec4f, sky: vec4f, final_rgb: vec4f, }
struct View { width: u32, height: u32, epoch: u32, use_moments: u32, }
`;

const REPRESENTATIVE = /* wgsl */ `
fn representative(tile: vec2u) -> u32 {
  let shift = view.use_moments >> 8u;
  let size = 1u << shift;
  for (var corner = 0u; corner < size * size; corner++) {
    let pixel = tile * size + vec2u(corner & (size - 1u), corner >> shift);
    if (pixel.x < view.width && pixel.y < view.height) {
      let index = pixel.y * view.width + pixel.x;
      if (surface[index].position_key.w > 0.0) {
        return index;
      }
    }
  }
  return 0xffffffffu;
}
`;

export function giB0FieldWgsl() {
  return /* wgsl */ `
${FIELD_TYPES}
const RAYS = ${B.raysPerProbe}u;
struct Ray { origin_limit: vec4f, direction: vec4f, budget: vec4u, }
struct TraceResult { classification: vec4u, distance_normal: vec4f, work: vec4u, }
struct LitRay { radiance_valid: vec4f, visibility_work: vec4u, }

@group(0) @binding(0) var<storage, read> rays: array<Ray>;
@group(0) @binding(1) var<storage, read> hits: array<TraceResult>;
@group(0) @binding(2) var<storage, read> samples: array<LitRay>;
@group(0) @binding(3) var<storage, read_write> candidate: array<Probe>;
@group(0) @binding(4) var<uniform> generation: vec4u;

@group(0) @binding(5) var<storage, read> published: array<Probe>;
@group(0) @binding(6) var<storage, read> surface: array<Surface>;
@group(0) @binding(7) var<storage, read_write> pixels: array<Pixel>;
@group(0) @binding(8) var<uniform> view: View;
@group(0) @binding(9) var<storage, read> low_rate: array<Pixel>;
@group(0) @binding(10) var<storage, read> links: array<u32>;

var<workgroup> sum_light: array<vec4f, 64>;
var<workgroup> sum_visibility: array<vec4f, 64>;
var<workgroup> sum_weights: array<vec4f, 64>;
var<workgroup> distance_range: array<vec2f, 64>;

@compute @workgroup_size(64)
fn integrate(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let probe = group.x;
  let face = group.y;
  let normal = NORMALS[face];
  var irradiance = vec3f(0.0);
  var valid_light = 0.0;
  var cosine_total = 0.0;
  var valid_sky = 0.0;
  var escaped = 0.0;
  var distance_weight = 0.0;
  var first = 0.0;
  var second = 0.0;
  var closest_hit = 1e20;
  var farthest = 0.0;
  for (var index = lane; index < RAYS; index += 64u) {
    let at = probe * RAYS + index;
    let cosine = max(0.0, dot(normal, rays[at].direction.xyz));
    let sample = samples[at];
    cosine_total += cosine;
    valid_light += cosine * sample.radiance_valid.a;
    irradiance += sample.radiance_valid.rgb * sample.radiance_valid.a * cosine;
    valid_sky += f32(sample.visibility_work.y) * cosine;
    escaped += f32(sample.visibility_work.x) * cosine;
    if (sample.visibility_work.y != 0u && cosine > 0.0 && best_face(rays[at].direction.xyz) == face) {
      let distance = hits[at].distance_normal.x;
      distance_weight += cosine;
      first += distance * cosine;
      second += distance * distance * cosine;
      farthest = max(farthest, distance);
      if (hits[at].classification.x == ${T.status.hit}u) {
        closest_hit = min(closest_hit, distance);
      }
    }
  }
  sum_light[lane] = vec4f(irradiance, valid_light);
  sum_visibility[lane] = vec4f(escaped, first, second, distance_weight);
  sum_weights[lane] = vec4f(cosine_total, valid_sky, 0.0, 0.0);
  distance_range[lane] = vec2f(closest_hit, farthest);
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      sum_light[lane] += sum_light[lane + stride];
      sum_visibility[lane] += sum_visibility[lane + stride];
      sum_weights[lane] += sum_weights[lane + stride];
      distance_range[lane] = vec2f(min(distance_range[lane].x, distance_range[lane + stride].x),
        max(distance_range[lane].y, distance_range[lane + stride].y));
    }
    workgroupBarrier();
  }
  if (lane == 0u) {
    let energy = sum_light[0];
    let visibility = sum_visibility[0];
    let weights = sum_weights[0];
    let total = max(weights.x, 1e-8);
    candidate[probe].irradiance[face] = vec4f(energy.rgb * (4.0 / f32(RAYS)), energy.a / total);
    candidate[probe].visibility[face] = vec4f(visibility.x / total, visibility.yz / max(visibility.w, 1e-8), weights.y / total);
    candidate[probe].distance_range[face] = vec4f(distance_range[0], visibility.w, 0.0);
    if (face == 0u) {
      candidate[probe].position_epoch = vec4f(rays[probe * RAYS].origin_limit.xyz, f32(generation.x));
    }
  }
}

fn best_face(direction: vec3f) -> u32 {
  let magnitude = abs(direction);
  if (magnitude.x >= max(magnitude.y, magnitude.z)) {
    return select(1u, 0u, direction.x >= 0.0);
  }
  if (magnitude.y >= magnitude.z) {
    return select(3u, 2u, direction.y >= 0.0);
  }
  return select(5u, 4u, direction.z >= 0.0);
}

${REPRESENTATIVE}

@compute @workgroup_size(8, 8)
fn gather(@builtin(global_invocation_id) invocation: vec3u) {
  let tile_shift = view.use_moments >> 8u;
  let tile_size = 1u << tile_shift;
  let extent = (vec2u(view.width, view.height) + tile_size - 1u) / tile_size;
  if (any(invocation.xy >= extent)) {
    return;
  }
  let destination = invocation.y * extent.x + invocation.x;
  var output = Pixel(vec4f(0.0), vec4f(0.0), vec4f(0.0));
  let index = representative(invocation.xy);
  if (index != 0xffffffffu) {
    let receiver = surface[index];
    let face = best_face(receiver.normal_weight.xyz);
    var weight = 0.0;
    var sky_weight = 0.0;
    for (var probe = 0u; probe < arrayLength(&published); probe++) {
      let state = published[probe].position_epoch;
      let offset = receiver.position_key.xyz - state.xyz;
      let distance = length(offset);
      if (view.epoch == 0u || u32(state.w) != view.epoch || dot(offset, receiver.normal_weight.xyz) > 0.06) {
        continue;
      }
      let other_face = best_face(offset);
      let moments = published[probe].visibility[other_face];
      if ((view.use_moments & 4u) != 0u) {
        if (links[destination * arrayLength(&published) + probe] != ${T.status.clear}u) {
          continue;
        }
      } else if ((view.use_moments & 1u) != 0u) {
        let range = published[probe].distance_range[other_face];
        let sigma = sqrt(max(0.0, moments.z - moments.y * moments.y));
        let visibility_limit = select(moments.y + 0.12 + 0.35 * sigma, range.x,
          (view.use_moments & 2u) != 0u && range.x < 1e19);
        if (moments.w < 0.9999 || range.z == 0.0 || distance > min(visibility_limit, range.y)) {
          continue;
        }
      }
      let contribution = 1.0 / (0.04 + distance * distance);
      let energy = published[probe].irradiance[face];
      let sky = published[probe].visibility[face];
      if (energy.a >= 0.9999) {
        output.diffuse += vec4f(energy.rgb, 1.0) * contribution;
        weight += contribution;
      }
      if (sky.w >= 0.9999) {
        output.sky.x += sky.x * contribution;
        sky_weight += contribution;
      }
    }
    if (weight > 0.0) {
      output.diffuse /= weight;
    }
    if (sky_weight > 0.0) {
      output.sky.x /= sky_weight;
      output.sky.y = 1.0;
    }
    output.sky.z = receiver.position_key.w;
  }
  pixels[destination] = output;
}

@compute @workgroup_size(8, 8)
fn compose(@builtin(global_invocation_id) invocation: vec3u) {
  if (invocation.x >= view.width || invocation.y >= view.height) {
    return;
  }
  let index = invocation.y * view.width + invocation.x;
  let receiver = surface[index];
  let tile_size = 1u << (view.use_moments >> 8u);
  let tile = invocation.xy / tile_size;
  var result = low_rate[tile.y * ((view.width + tile_size - 1u) / tile_size) + tile.x];
  let sample_index = representative(tile);
  if (sample_index == 0xffffffffu || result.sky.z != receiver.position_key.w) {
    result = Pixel(vec4f(0.0), vec4f(0.0), vec4f(0.0));
  } else {
    let sample = surface[sample_index];
    let separation = abs(dot(receiver.position_key.xyz - sample.position_key.xyz, sample.normal_weight.xyz));
    if (separation > 0.03 || dot(sample.normal_weight.xyz, receiver.normal_weight.xyz) < 0.95) {
      result = Pixel(vec4f(0.0), vec4f(0.0), vec4f(0.0));
    }
  }
  let supported = result.diffuse.a > 0.0;
  result.final_rgb = vec4f(select(vec3f(0.04), result.diffuse.rgb, supported) * receiver.normal_weight.w, select(0.0, 1.0, supported));
  pixels[index] = result;
}
`;
}

export function giB0LinksWgsl() {
  return giB0SparseTraceWgsl(/* wgsl */ `
${FIELD_TYPES}
@group(0) @binding(5) var<storage, read> published: array<Probe>;
@group(0) @binding(6) var<storage, read> surface: array<Surface>;
@group(0) @binding(7) var<storage, read_write> link_output: array<u32>;
@group(0) @binding(8) var<uniform> view: View;
${REPRESENTATIVE}

@compute @workgroup_size(${T.workgroupSize})
fn visibility_links(@builtin(global_invocation_id) invocation: vec3u) {
  let tile_size = 1u << (view.use_moments >> 8u);
  let width = (view.width + tile_size - 1u) / tile_size;
  let probes = arrayLength(&published);
  let lane = invocation.x;
  if (lane >= arrayLength(&link_output)) {
    return;
  }
  let tile = lane / probes;
  let probe = published[lane % probes].position_epoch;
  let index = representative(vec2u(tile % width, tile / width));
  link_output[lane] = STATUS_UNKNOWN;
  if (index == 0xffffffffu || view.epoch == 0u || u32(probe.w) != view.epoch) {
    return;
  }
  let receiver = surface[index];
  let offset = receiver.position_key.xyz + receiver.normal_weight.xyz * ${B.probeGuard} - probe.xyz;
  let distance = length(offset);
  if (distance > ${B.maxLinkDistance} || dot(offset, receiver.normal_weight.xyz) > 0.06) {
    return;
  }
  if (distance < STEP_GUARD) {
    return;
  }
  let query = Ray(vec4f(probe.xyz, distance), vec4f(offset / distance, 0.0), vec4u(${B.linkSteps}u, ${B.linkRefinements}u, 0u, 0u));
  link_output[lane] = trace(query).classification.x;
}
`);
}
