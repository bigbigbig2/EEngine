import { fogBindingsWgsl } from "./fog.js";
/** Adapted Takram three-geospatial b012ad06 (MIT). Original density/remap,
 * dual-HG / eight-octave scattering and local secondary integration preserved.
 * Coordinates are Y-up metres; spherical layer intersections retain curvature.
 * Notices/source map: render/assets/clouds/LICENSE and docs/porting/renderer.md. */
export const CLOUD_TYPES_WGSL = /* wgsl */ `
struct CloudParameters {
  control: vec4f, // enabled, coverage, absolute seconds, km/world
  sun_scattering: vec4f,
  irradiance_absorption: vec4f,
  wind: vec4f,
  layers: array<vec4f, 3>, // altitude, top, density scale, shape amount
  details: array<vec4f, 3>, // detail amount, weather exponent, height bias, filter width
  profiles: array<vec4f, 3>, // exp term/exponent/linear/constant
  anchor: vec4f,
  light_x: vec4f,
  light_y: vec4f,
  light_z: vec4f,
  extents: vec4f,
  reserved: vec4f,
  padding: vec4f,
  cascade_anchors: array<vec4f, 3>,
}
struct CloudOptics { luminance: vec3f, transmittance: vec3f }
fn cloud_identity() -> CloudOptics { return CloudOptics(vec3f(0.0), vec3f(1.0)); }
fn cloud_compose(a: CloudOptics, b: CloudOptics) -> CloudOptics {
  return CloudOptics(a.luminance + a.transmittance * b.luminance, a.transmittance * b.transmittance);
}
fn cloud_step(sigma: vec3f, source: vec3f, distance: f32) -> CloudOptics {
  let t = exp(-sigma * distance);
  let integral = select(vec3f(distance), (1.0 - t) / max(sigma, vec3f(1e-20)), sigma > vec3f(1e-7));
  return CloudOptics(source * integral, t);
}
fn cloud_partial(a: CloudOptics, b: CloudOptics, fraction: f32) -> CloudOptics {
  let segment_t = clamp(b.transmittance / max(a.transmittance, vec3f(1e-20)), vec3f(1e-20), vec3f(1.0));
  let partial_t = pow(segment_t, vec3f(fraction));
  let ratio = select(vec3f(fraction), (1.0 - partial_t) / max(1.0 - segment_t, vec3f(1e-20)), segment_t < vec3f(.99999));
  return CloudOptics(a.luminance + (b.luminance - a.luminance) * ratio, a.transmittance * partial_t);
}
fn cloud_planet(world: vec3f, parameters: CloudParameters) -> vec3f {
  return world * (parameters.control.w * 1000.0) + vec3f(0.0, 6360000.0, 0.0);
}
fn cloud_sphere(origin: vec3f, direction: vec3f, radius: f32) -> vec2f {
  let b = dot(origin, direction);
  let c = dot(origin, origin) - radius * radius;
  let discriminant = b * b - c;
  if discriminant < 0.0 { return vec2f(1e30, -1e30); }
  let h = sqrt(discriminant);
  return vec2f(-b - h, -b + h);
}
struct CloudIntervals { ranges: array<vec2f, 6>, count: u32, length: f32 }
fn cloud_intervals(origin: vec3f, direction: vec3f, maximum: f32, p: CloudParameters) -> CloudIntervals {
  var result: CloudIntervals;
  if p.control.x == 0.0 { return result; }
  // Split shells by all sphere crossings, then classify the disjoint intervals.
  var endpoints: array<f32, 14>;
  endpoints[0] = 0.0; endpoints[1] = maximum;
  var count = 2u;
  for (var i = 0u; i < 3u; i++) {
    for (var face = 0u; face < 2u; face++) {
      let height = select(p.layers[i].x, p.layers[i].y, face == 1u);
      let hit = cloud_sphere(origin, direction, 6360000.0 + height);
      endpoints[count] = clamp(hit.x, 0.0, maximum);
      endpoints[count + 1u] = clamp(hit.y, 0.0, maximum);
      count += 2u;
    }
  }
  for (var i = 1u; i < count; i++) {
    var j = i;
    while j > 0u && endpoints[j] < endpoints[j - 1u] {
      let swap = endpoints[j]; endpoints[j] = endpoints[j - 1u]; endpoints[j - 1u] = swap; j--;
    }
  }
  for (var i = 0u; i + 1u < count; i++) {
    let low = endpoints[i]; let high = endpoints[i + 1u];
    let height = length(origin + direction * (.5 * (low + high))) - 6360000.0;
    var inside = false;
    for (var layer = 0u; layer < 3u; layer++) {
      inside = inside || (height >= p.layers[layer].x && height <= p.layers[layer].y && p.layers[layer].z > 0.0);
    }
    if inside && high > low {
      if result.count > 0u && result.ranges[result.count - 1u].y == low {
        result.ranges[result.count - 1u].y = high;
      } else {
        result.ranges[result.count] = vec2f(low, high); result.count++;
      }
      result.length += high - low;
    }
  }
  return result;
}
fn cloud_path_distance(intervals: CloudIntervals, distance: f32) -> f32 {
  var remaining = distance;
  for (var i = 0u; i < intervals.count; i++) {
    let range = intervals.ranges[i]; let size = range.y - range.x;
    if remaining <= size { return range.x + remaining; }
    remaining -= size;
  }
  return select(0.0, intervals.ranges[max(intervals.count, 1u) - 1u].y, intervals.count > 0u);
}
`;

export function fogAtmosphereWgsl(trans: string, sampler: string): string {
  return `
fn fog_sunlight(point: vec3f) -> vec3f {
  let radius = clamp(length(point)*.001, ATMOSPHERE_BOTTOM_RADIUS, ATMOSPHERE_TOP_RADIUS);
  let cosine = dot(normalize(point), cloud_parameters.sun_scattering.xyz);
  let sine = ATMOSPHERE_BOTTOM_RADIUS/radius;
  let horizon = smoothstep(-sine*.004675, sine*.004675, cosine+sqrt(max(1.0-sine*sine,0.0)));
  return cloud_parameters.irradiance_absorption.rgb * textureSampleLevel(${trans}, ${sampler}, atmosphere_transmittance_uv(radius,cosine), 0.0).rgb *
    horizon * vec3f(98242.786222,69954.398112,66475.012354) * ATMOSPHERE_LUMINANCE_SCALE;
}
fn fog_skylight(point: vec3f) -> vec3f {
  let radius = clamp(length(point)*.001, ATMOSPHERE_BOTTOM_RADIUS, ATMOSPHERE_TOP_RADIUS);
  let cosine = dot(normalize(point), cloud_parameters.sun_scattering.xyz);
  let uv = vec2f(atmosphere_unit_coord(cosine*.5+.5,64.0), atmosphere_unit_coord((radius-6360.0)/60.0,16.0));
  return textureSampleLevel(cloud_irradiance, ${sampler}, uv, 0.0).rgb * ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE * .5;
}
`;
}

export function cloudBindingsWgsl(group: number, first: number, solarOnly = false): string {
  return /* wgsl */ `
${CLOUD_TYPES_WGSL}
@group(${group}) @binding(${first}) var<uniform> cloud_parameters: CloudParameters;
@group(${group}) @binding(${first + 1}) var cloud_shadow: texture_2d_array<f32>;
${
  solarOnly
    ? ""
    : `
@group(${group}) @binding(${first + 2}) var cloud_weather: texture_2d<f32>;
@group(${group}) @binding(${first + 3}) var cloud_shape: texture_3d<f32>;
@group(${group}) @binding(${first + 4}) var cloud_detail: texture_3d<f32>;
@group(${group}) @binding(${first + 5}) var cloud_sampler: sampler;
@group(${group}) @binding(${first + 6}) var cloud_irradiance: texture_2d<f32>;
`
}
@group(${group}) @binding(31) var cloud_total_tau: texture_2d_array<f32>;
${CLOUD_SOLAR_WGSL}
${solarOnly ? "" : CLOUD_DENSITY_WGSL + CLOUD_LIGHTING_WGSL + fogBindingsWgsl(group)}
`;
}

export const CLOUD_SOLAR_WGSL = /* wgsl */ `
struct CloudShadowLocation { uv: vec2f, nodes: vec3f }
fn cloud_shadow_location(position: vec3f, offset: f32, cascade: u32) -> CloudShadowLocation {
  let p = cloud_parameters;
  let relative = position - p.cascade_anchors[cascade].xyz;
  let uv = vec2f(dot(relative, p.light_x.xyz), dot(relative, p.light_y.xyz)) / (2.0 * p.extents[cascade]) + .5;
  let ray = position + vec3f(0.0, 6360000.0, 0.0);
  let top = max(max(p.layers[0].y, p.layers[1].y), p.layers[2].y);
  let to_top = cloud_sphere(ray, p.sun_scattering.xyz, 6360000.0 + top).y;
  let origin = ray + p.sun_scattering.xyz * max(0.0, to_top);
  let distance = max(0.0, to_top - offset);
  var nodes = vec3f(0.0);
  for (var layer = 0u; layer < 3u; layer++) {
    let high = cloud_sphere(origin, -p.sun_scattering.xyz, 6360000.0 + p.layers[layer].y).x;
    let low = cloud_sphere(origin, -p.sun_scattering.xyz, 6360000.0 + p.layers[layer].x).x;
    let begin = max(0.0, high);
    nodes[layer] = clamp((distance - begin) / max(max(begin, low) - begin, 1e-5) * 8.0, 0.0, 8.0);
  }
  return CloudShadowLocation(uv, nodes);
}
fn cloud_filtered_query(position: vec3f, offset: f32, cascade: u32, total: bool) -> f32 {
  let location = cloud_shadow_location(position, offset, cascade);
  if any(location.uv < vec2f(0.0)) || any(location.uv > vec2f(1.0)) { return 0.0; }
  let size = vec2i(textureDimensions(cloud_shadow));
  let texel = location.uv * vec2f(size) - .5;
  let fraction = fract(texel);
  var tau = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let coord = clamp(vec2i(floor(texel)) + vec2i(i32(tap & 1u), i32(tap >> 1u)), vec2i(0), size - 1);
    let weight = select(1.0 - fraction.x, fraction.x, (tap & 1u) != 0u) * select(1.0 - fraction.y, fraction.y, (tap >> 1u) != 0u);
    var value = 0.0;
    if total {
      value = textureLoad(cloud_total_tau, coord, i32(cascade), 0).x;
    } else {
      for (var layer = 0u; layer < 3u; layer++) {
        let location_node = location.nodes[layer];
        let first = textureLoad(cloud_shadow, coord, i32((cascade * 3u + layer) * 2u), 0);
        let second = textureLoad(cloud_shadow, coord, i32((cascade * 3u + layer) * 2u + 1u), 0);
        let node = u32(floor(location_node));
        var before = 0.0;
        var after = 0.0;
        if node > 0u { let n = node - 1u; before = select(first[n % 4u], second[n % 4u], n >= 4u); }
        if node < 8u { after = select(first[node % 4u], second[node % 4u], node >= 4u); } else { after = before; }
        value += mix(before, after, fract(location_node));
      }
    }
    tau += value * weight;
  }
  return tau;
}
fn cloud_filtered_shadow(position: vec3f, offset: f32, cascade: u32) -> f32 {
  return cloud_filtered_query(position, offset, cascade, false);
}
fn cloud_solar_tau(position: vec3f, offset: f32) -> f32 {
  let p = cloud_parameters;
  if p.control.x == 0.0 { return 0.0; }
  var cascade = 2u;
  var distance = 0.0;
  for (var i = 0u; i < 3u; i++) {
    let relative = position - p.cascade_anchors[i].xyz;
    distance = max(abs(dot(relative, p.light_x.xyz)), abs(dot(relative, p.light_y.xyz)));
    if distance < p.extents[i] * .9 { cascade = i; break; }
  }
  var tau = cloud_filtered_shadow(position, offset, cascade);
  if cascade < 2u {
    let transition = smoothstep(p.extents[cascade] * .8, p.extents[cascade] * .9, distance);
    if transition > 0.0 { tau = mix(tau, cloud_filtered_shadow(position, offset, cascade + 1u), transition); }
  }
  return tau;
}
fn cloud_solar_world(world: vec3f) -> f32 {
  let p = cloud_parameters;
  if p.control.x == 0.0 { return 1.0; }
  let position = world * (p.control.w * 1000.0);
  let planet = position + vec3f(0.0, 6360000.0, 0.0);
  let bottom = min(min(p.layers[0].x, p.layers[1].x), p.layers[2].x);
  // Radius below every shell and an outward sun ray proves all near-side
  // shell optical depth lies above this receiver, including curved horizons.
  if length(planet) < 6360000.0 + bottom && dot(planet, p.sun_scattering.xyz) > 0.0 {
    var cascade = 2u;
    for (var i = 0u; i < 3u; i++) {
      let relative = position - p.cascade_anchors[i].xyz;
      let d = max(abs(dot(relative, p.light_x.xyz)), abs(dot(relative, p.light_y.xyz)));
      if d < p.extents[i] * .9 { cascade = i; break; }
    }
    let relative = position - p.cascade_anchors[cascade].xyz;
    let d = max(abs(dot(relative, p.light_x.xyz)), abs(dot(relative, p.light_y.xyz)));
    var tau = cloud_filtered_query(position, 0.0, cascade, true);
    if cascade < 2u {
      let blend = smoothstep(p.extents[cascade] * .8, p.extents[cascade] * .9, d);
      if blend > 0.0 { tau = mix(tau, cloud_filtered_query(position, 0.0, cascade + 1u, true), blend); }
    }
    return exp(-tau);
  }
  return exp(-cloud_solar_tau(position, 0.0));
}
`;

export const CLOUD_DENSITY_WGSL = /* wgsl */ `
struct CloudMedia { scattering: f32, extinction: f32, weight: vec3f, height: vec3f }
fn cloud_remap(value: f32, low: f32, high: f32) -> f32 {
  return clamp((value - low) / max(high - low, 1e-6), 0.0, 1.0);
}
fn cloud_media_selected(planet: vec3f, lod: f32, selected: u32) -> CloudMedia {
  let p = cloud_parameters;
  var result: CloudMedia;
  if p.control.x == 0.0 { return result; }
  let height = length(planet) - 6360000.0;
  let wind = p.wind.xy * p.control.z;
  let local = planet - vec3f(0.0, 6360000.0, 0.0);
  let uv = (local.xz - wind) / 100000.0;
  let weather = textureSampleLevel(cloud_weather, cloud_sampler, uv, 0.0).rgb;
  var density = vec3f(0.0);
  var fraction = vec3f(0.0);
  for (var i = 0u; i < 3u; i++) {
    if selected < 3u && selected != i { continue; }
    let l = p.layers[i]; let detail = p.details[i];
    fraction[i] = cloud_remap(height, l.x, l.y);
    if height < l.x || height > l.y { continue; }
    let biased = pow(fraction[i], detail.z);
    let cap = 1.0 - pow(clamp(biased * 2.0 - 1.0, -1.0, 1.0), 2.0);
    let factor = 1.0 - p.control.y * cap;
    density[i] = cloud_remap(mix(pow(weather[i], detail.y), 1.0, detail.w), factor, factor + detail.w);
  }
  if all(density <= vec3f(1e-5)) { return result; }
  let shape_position = (local - vec3f(wind.x, 0.0, wind.y)) / 20000.0;
  let shape = textureSampleLevel(cloud_shape, cloud_sampler, shape_position, max(0.0, lod)).r;
  var detail_noise = 0.0;
  if lod < 1.0 { detail_noise = textureSampleLevel(cloud_detail, cloud_sampler, shape_position * 8.0, max(0.0, lod)).r; }
  for (var i = 0u; i < 3u; i++) {
    if selected < 3u && selected != i { continue; }
    let d = p.details[i]; let profile = p.profiles[i];
    density[i] = cloud_remap(density[i], (1.0 - shape) * p.layers[i].w, 1.0);
    if lod < 1.0 {
      let modifier = mix(pow(detail_noise, 6.0), 1.0 - detail_noise, cloud_remap(fraction[i], .2, .4)) * d.x;
      density[i] = cloud_remap(density[i] * 2.0, modifier * .5, 1.0);
    }
    let distribution = profile.x * exp(profile.y * fraction[i]) + profile.z * fraction[i] + profile.w;
    density[i] = clamp(density[i] * p.layers[i].z * distribution, 0.0, 1.0);
  }
  let sum = density.x + density.y + density.z;
  result.weight = density / max(sum, 1e-20);
  result.height = fraction;
  result.scattering = sum * p.sun_scattering.w;
  result.extinction = sum * (p.sun_scattering.w + p.irradiance_absorption.w);
  return result;
}
fn cloud_media(planet: vec3f, lod: f32) -> CloudMedia {
  return cloud_media_selected(planet, lod, 3u);
}
fn cloud_extinction(planet: vec3f, lod: f32) -> f32 {
  return cloud_media_selected(planet, lod, 3u).extinction;
}
`;

export const CLOUD_LIGHTING_WGSL = /* wgsl */ `
fn cloud_phase(cosine: f32, attenuation: f32) -> f32 {
  let g = vec2f(.7, -.2) * attenuation;
  let g2 = g * g;
  let hg = .07957747154594767 * (1.0 - g2) / max(vec2f(1e-7), pow(1.0 + g2 - 2.0 * g * cosine, vec2f(1.5)));
  return dot(hg, vec2f(.5));
}
fn cloud_multiple(tau: f32, cosine: f32) -> f32 {
  var coefficients = vec3f(1.0); var result = 0.0;
  for (var i = 0u; i < 8u; i++) {
    result += coefficients.x * exp(-tau * coefficients.y) * cloud_phase(cosine, coefficients.z);
    coefficients *= .5;
  }
  return result;
}
// Takram secondary profile: 2 local sun samples / 3 ground samples. Preserve
// geometric increasing distances and return the actual covered interval end.
fn cloud_local_tau(origin: vec3f, direction: vec3f, count: u32, lod: f32) -> vec2f {
  var step = 100.0 / f32(count); var distance = 0.0; var tau = 0.0;
  for (var i = 0u; i < count; i++) {
    tau += cloud_extinction(origin + direction * (distance + .5 * step), lod) * step;
    distance += step; step *= 2.0;
  }
  return vec2f(tau, distance);
}
fn cloud_source(position: vec3f, phases: array<f32, 8>, media: CloudMedia, sun: vec3f, sky: vec3f, lod: f32) -> vec3f {
  let p = cloud_parameters;
  let normal = normalize(position);
  let local = position - vec3f(0.0, 6360000.0, 0.0);
  let sun_segment = cloud_local_tau(position, p.sun_scattering.xyz, 2u, lod);
  let tau = sun_segment.x + cloud_solar_tau(local, sun_segment.y);
  var multiple = 0.0;
  var coefficient = 1.0;
  for (var i = 0u; i < 8u; i++) {
    multiple += coefficient * exp(-tau * coefficient) * phases[i];
    coefficient *= .5;
  }
  var radiance = sun * multiple;
  if lod < .5 {
    let ground_tau = cloud_local_tau(position, -normal, 3u, lod).x;
    let ground = .3 * .3183098861837907 * (sky + (1.0 - p.control.y) * sun * max(dot(normal, p.sun_scattering.xyz), 0.0));
    radiance += ground * exp(-ground_tau) * .07957747154594767;
  }
  let gradient = dot(media.height * .5 + .5, media.weight);
  radiance += sky * (.07957747154594767 * gradient);
  return radiance * media.scattering * (1.0 - .8 * exp(-media.extinction * 150.0));
}
`;

/** Local joint air/cloud coefficient integration. Clear spans call the existing
 * LUT exactly; cloud spans derive equivalent air coefficients before adding
 * cloud sigma/source. All results are unexposed linear Rec709. */
export const FOG_INCIDENT_WGSL = /* wgsl */ `
var<private> fog_incident_sun: vec3f;
var<private> fog_incident_sky: vec3f;
fn fog_light_count()->u32{return fog_header().control.z;}
fn fog_light_index(index:u32)->u32{return index;}
fn fog_sunlight(point: vec3f) -> vec3f { return fog_incident_sun; }
fn fog_skylight(point: vec3f) -> vec3f { return fog_incident_sky; }
`;
export const CLOUD_TRANSPORT_WGSL =
  FOG_INCIDENT_WGSL +
  /* wgsl */ `
fn fog_update_incident(point: vec3f, trans: texture_2d<f32>, s: sampler) {
  let radius = clamp(length(point)*.001, ATMOSPHERE_BOTTOM_RADIUS, ATMOSPHERE_TOP_RADIUS);
  let cosine = dot(normalize(point), cloud_parameters.sun_scattering.xyz);
  let sine = ATMOSPHERE_BOTTOM_RADIUS/radius;
  fog_incident_sun = cloud_parameters.irradiance_absorption.rgb * textureSampleLevel(trans,s,atmosphere_transmittance_uv(radius,cosine),0.0).rgb *
    smoothstep(-sine*.004675,sine*.004675,cosine+sqrt(max(1.0-sine*sine,0.0))) * vec3f(98242.786222,69954.398112,66475.012354)*ATMOSPHERE_LUMINANCE_SCALE;
  let uv = vec2f(atmosphere_unit_coord(cosine*.5+.5,64.0),atmosphere_unit_coord((radius-6360.0)/60.0,16.0));
  fog_incident_sky = textureSampleLevel(cloud_irradiance,s,uv,0.0).rgb*ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE*ATMOSPHERE_LUMINANCE_SCALE*.5;
}

// One joint prefix describes overlapping air/cloud/fog, never stacked fog HDR.
fn cloud_transport_intervals(origin: vec3f, direction: vec3f, maximum: f32) -> CloudIntervals {
  var result = cloud_intervals(origin, direction, maximum, cloud_parameters);
  if !fog_enabled() { return result; }
  let h = fog_header();
  let camera = h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0);
  let delta = origin-camera;
  let projection = dot(delta,direction);
  let d = projection*projection-dot(delta,delta)+h.height.z*h.height.z;
  if d <= 0.0 { return result; }
  let low = clamp(-projection-sqrt(d),0.0,maximum);
  let high = clamp(-projection+sqrt(d),0.0,maximum);
  if high <= low { return result; }
  // A single enclosing support avoids overflowing the six shell intervals.
  // Empty spans inside it still use exact zero-run air transport.
  var begin = low;
  var end = high;
  if result.count > 0u { begin=min(begin,result.ranges[0].x); end=max(end,result.ranges[result.count-1u].y); }
  result.ranges[0]=vec2f(begin,end); result.count=1u; result.length=end-begin;
  return result;
}
fn cloud_clear_air(start: vec3f, end: vec3f, trans: texture_2d<f32>, scattering: texture_3d<f32>,
  higher: texture_3d<f32>, s: sampler) -> CloudOptics {
  let p = cloud_parameters;
  let result = atmosphere_to_point(start * .001, end * .001, p.sun_scattering.xyz, trans, scattering, higher, s);
  return CloudOptics(max(result.inscattering, vec3f(0.0)), clamp(result.transmittance, vec3f(0.0), vec3f(1.0)));
}
// All fog supports enter cloud_transport_intervals. Gaps and tails therefore
// contain only clear atmosphere; never nest a second fog march inside the joint
// integrator (this also prevents exponential driver inlining).
fn cloud_air(start: vec3f, end: vec3f, trans: texture_2d<f32>, scattering: texture_3d<f32>,
  higher: texture_3d<f32>, s: sampler) -> CloudOptics {
  return cloud_clear_air(start,end,trans,scattering,higher,s);
}
struct CloudRayState {
  optics: CloudOptics,
  phases: array<f32, 8>,
  air_end: f32,
  sigma_air: vec3f,
  air_source: vec3f,
  sunlight: vec3f,
  skylight: vec3f,
  weighted_depth: f32,
  depth_weight: f32,
  air_valid: bool,
  air_distance: f32,
  air_endpoint: AtmosphereScatteringSample,
  air_transmission: vec3f,
  air_ground: bool,
  cell_end: f32,
  cell_boundary: f32,
  cell_middle: f32,
  cell_lod: f32,
  cell_media: CloudMedia,
  cell_source: vec3f,
  cell_source_valid: bool,
  cloud_hit: bool,
}
fn cloud_ray_state(direction: vec3f) -> CloudRayState {
  var state: CloudRayState;
  state.optics = cloud_identity();
  state.air_end = -1.0;
  var coefficient = 1.0;
  let cosine = dot(direction, cloud_parameters.sun_scattering.xyz);
  for (var i = 0u; i < 8u; i++) {
    state.phases[i] = cloud_phase(cosine, coefficient);
    coefficient *= .5;
  }
  return state;
}
fn cloud_update_air(state: ptr<function, CloudRayState>, origin: vec3f, direction: vec3f,
  low: f32, high: f32, trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) {
  let distance = max(high - low, 1e-5);
  let start = (origin + direction * low) * .001;
  let end = (origin + direction * high) * .001;
  let r = length(start);
  let re = atmosphere_clamp_radius(length(end));
  let mu = dot(start, direction) / max(r, 1e-5);
  let mus = dot(start, cloud_parameters.sun_scattering.xyz) / max(r, 1e-5);
  let mue = dot(end, direction) / max(re, 1e-5);
  let muse = dot(end, cloud_parameters.sun_scattering.xyz) / max(re, 1e-5);
  let nu = dot(direction, cloud_parameters.sun_scattering.xyz);
  let ground = atmosphere_ground(r, mu);
  var a: AtmosphereScatteringSample;
  var transmission_start: vec3f;
  if (*state).air_valid && abs((*state).air_distance - low) < .001 && (*state).air_ground == ground {
    a = (*state).air_endpoint;
    transmission_start = (*state).air_transmission;
  } else {
    a = atmosphere_sample(scattering, higher, s, r, mu, mus, nu, ground);
    transmission_start = textureSampleLevel(trans, s, atmosphere_transmittance_uv(r, select(mu, -mu, ground)), 0.0).rgb;
  }
  let b = atmosphere_sample(scattering, higher, s, re, mue, muse, nu, ground);
  let transmission_end = textureSampleLevel(trans, s, atmosphere_transmittance_uv(re, select(mue, -mue, ground)), 0.0).rgb;
  let t = min(select(transmission_start / max(transmission_end, vec3f(1e-5)), transmission_end / max(transmission_start, vec3f(1e-5)), ground), vec3f(1.0));
  let mie = (a.mie - t * b.mie) * smoothstep(0.0, .01, mus);
  let radiance = ((a.rayleigh - t * b.rayleigh) * atmosphere_rayleigh_phase(nu) + mie * atmosphere_mie_phase(.8, nu) + a.higher_order - t * b.higher_order) * ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE;
  let air = CloudOptics(max(radiance, vec3f(0.0)), clamp(t, vec3f(0.0), vec3f(1.0)));
  (*state).air_valid = true;
  (*state).air_distance = high;
  (*state).air_endpoint = b;
  (*state).air_transmission = transmission_end;
  (*state).air_ground = ground;

  (*state).sigma_air = -log(max(air.transmittance, vec3f(1e-20))) / distance;
  (*state).air_source = select(air.luminance / distance,
    air.luminance * (*state).sigma_air / max(1.0 - air.transmittance, vec3f(1e-20)), (*state).sigma_air > vec3f(1e-7));
  (*state).air_end = high;
  let point = origin + direction * (.5 * (low + high));
  let p = cloud_parameters;
  let radius = clamp(length(point) * .001, ATMOSPHERE_BOTTOM_RADIUS, ATMOSPHERE_TOP_RADIUS);
  let cosine = dot(normalize(point), p.sun_scattering.xyz);
  let horizon_sin = ATMOSPHERE_BOTTOM_RADIUS / radius;
  let horizon_cos = -sqrt(max(1.0 - horizon_sin * horizon_sin, 0.0));
  (*state).sunlight = p.irradiance_absorption.rgb * textureSampleLevel(trans, s, atmosphere_transmittance_uv(radius, cosine), 0.0).rgb *
    smoothstep(-horizon_sin * .004675, horizon_sin * .004675, cosine - horizon_cos) *
    vec3f(98242.786222, 69954.398112, 66475.012354) * ATMOSPHERE_LUMINANCE_SCALE;
  let uv = vec2f(atmosphere_unit_coord(cosine * .5 + .5, 64.0), atmosphere_unit_coord((radius - 6360.0) / 60.0, 16.0));
  (*state).skylight = textureSampleLevel(cloud_irradiance, s, uv, 0.0).rgb *
    ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE * ATMOSPHERE_LUMINANCE_SCALE * 6.283185307179586;
}
// Air refinement is ray-local. Comparing half coefficients (not composed
// endpoint L/T) detects internal variation that a telescoping LUT test misses.
fn cloud_select_air(state: ptr<function, CloudRayState>, origin: vec3f, direction: vec3f,
  low: f32, limit: f32, trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) {
  let radial = abs(dot(normalize(origin + direction * low), direction));
  var width = min(1600.0, max(100.0, 100.0 / max(radial, .0625)));
  for (var level = 0u; level < 5u; level++) {
    let high = min(limit, low + width);
    let middle = .5 * (low + high);
    var first: CloudRayState;
    first.air_valid = (*state).air_valid;
    first.air_distance = (*state).air_distance;
    first.air_endpoint = (*state).air_endpoint;
    first.air_transmission = (*state).air_transmission;
    first.air_ground = (*state).air_ground;
    cloud_update_air(&first, origin, direction, low, middle, trans, scattering, higher, s);
    var second: CloudRayState;
    second.air_valid = first.air_valid;
    second.air_distance = first.air_distance;
    second.air_endpoint = first.air_endpoint;
    second.air_transmission = first.air_transmission;
    second.air_ground = first.air_ground;
    cloud_update_air(&second, origin, direction, middle, high, trans, scattering, higher, s);
    let length = high - low;
    let sigma_scale = max(max(abs(first.sigma_air), abs(second.sigma_air)), vec3f(1e-12));
    let source_scale = max(max(abs(first.air_source), abs(second.air_source)), vec3f(1e-12));
    let sigma_error = abs(first.sigma_air - second.sigma_air);
    let source_error = abs(first.air_source - second.air_source);
    let sun_error = abs(first.sunlight - second.sunlight);
    let sky_error = abs(first.skylight - second.skylight);
    let needs_refinement = (any(sigma_error > .05 * sigma_scale) && any(sigma_error * length > vec3f(.002))) ||
      (any(source_error > .05 * source_scale) && any(source_error * length > vec3f(.00025))) ||
      any(sun_error > .05 * max(max(first.sunlight, second.sunlight), vec3f(1e-7))) ||
      any(sky_error > .05 * max(max(first.skylight, second.skylight), vec3f(1e-7)));
    // Diagnostic anchor: every attempted candidate includes both endpoints.
    if needs_refinement && width > 100.0 && high - low > 100.0 {
      width = max(100.0, width * .5);
      continue;
    }
    let optics = cloud_compose(cloud_step(first.sigma_air, first.air_source, middle - low),
      cloud_step(second.sigma_air, second.air_source, high - middle));
    (*state).sigma_air = -log(max(optics.transmittance, vec3f(1e-20))) / max(length, 1e-5);
    (*state).air_source = select(optics.luminance / max(length, 1e-5),
      optics.luminance * (*state).sigma_air / max(1.0 - optics.transmittance, vec3f(1e-20)), (*state).sigma_air > vec3f(1e-7));
    (*state).sunlight = .5 * (first.sunlight + second.sunlight);
    (*state).skylight = .5 * (first.skylight + second.skylight);
    (*state).air_end = high;
    (*state).air_valid = second.air_valid;
    (*state).air_distance = second.air_distance;
    (*state).air_endpoint = second.air_endpoint;
    (*state).air_transmission = second.air_transmission;
    (*state).air_ground = second.air_ground;
    // Diagnostic anchor: accepted macro; unconverged leaves remain explicit.
    break;
  }
}
// Preserve all physical shell crossings even when cloud_intervals merges
// overlapping supports. A thin layer must receive its own density sample.
fn cloud_next_boundary(origin: vec3f, direction: vec3f, low: f32, high: f32) -> f32 {
  var result = high;
  for (var layer = 0u; layer < 3u; layer++) {
    for (var face = 0u; face < 2u; face++) {
      let radius = 6360000.0 + select(cloud_parameters.layers[layer].x, cloud_parameters.layers[layer].y, face == 1u);
      let hits = cloud_sphere(origin, direction, radius);
      if hits.x > low + .01 { result = min(result, hits.x); }
      if hits.y > low + .01 { result = min(result, hits.y); }
    }
  }
  return fog_next_boundary(origin,direction,low,result);
}
fn cloud_advance_limit(state: ptr<function, CloudRayState>, origin: vec3f, direction: vec3f,
  low: f32, high: f32, domain_end: f32, minimum_step: f32, footprint: f32,
  trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) {
  var distance = low;
  var clear_start = low;
  var clear_pending = false;
  loop {
    if distance >= high || all((*state).optics.transmittance <= vec3f(.001)) { break; }
    if distance >= (*state).cell_end {
      var nominal = max(minimum_step, min(1000.0, 50.0 + .01 * distance));
      if fog_enabled() {
        let h=fog_header();
        let camera=h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0);
        if length(origin+direction*distance-camera)<h.height.z {
          nominal=min(nominal,max(.25,h.height.z/select(16.0,128.0,h.control.w>0u)));
        }
      }
      if distance >= (*state).cell_boundary {
        (*state).cell_boundary = cloud_next_boundary(origin, direction, distance, domain_end);
      }
      (*state).cell_end = min(distance + nominal, (*state).cell_boundary);
      (*state).cell_middle = .5 * (distance + (*state).cell_end);
      (*state).cell_lod = max(0.0, log2(max((*state).cell_middle * footprint / 100.0, 1.0)));
      (*state).cell_media = cloud_media(origin + direction * (*state).cell_middle, (*state).cell_lod);
      (*state).cloud_hit = (*state).cloud_hit || (*state).cell_media.extinction > 0.0;
      (*state).cell_source_valid = false;
      // Diagnostic anchor: one density cell, independent of optical splits.
    }
    let media = (*state).cell_media;
    let end = min(high, (*state).cell_end);
    let fog_point=origin+direction*(.5*(distance+end));
    var fog=FogValue(vec3f(0.0),vec3f(0.0));
    if fog_enabled() && any(fog_density(fog_point)>vec3f(0.0)) {
      fog_update_incident(fog_point,trans,s);
      fog=fog_world_value(fog_point,direction);
    }
    if media.extinction == 0.0 && all(fog.sigma==vec3f(0.0)) {
      if !clear_pending { clear_start = distance; clear_pending = true; }
      // Diagnostic anchor: strictly zero cells; never discard small nonzero tau.
      distance = end;
      (*state).air_end = -1.0;
      continue;
    }
    if clear_pending {
      (*state).optics = cloud_compose((*state).optics, cloud_air(origin + direction * clear_start, origin + direction * distance, trans, scattering, higher, s));
      // Diagnostic anchor: clear run flush.
      clear_pending = false;
    }
    if distance >= (*state).air_end - .001 {
      cloud_select_air(state, origin, direction, distance,
        (*state).cell_boundary, trans, scattering, higher, s);
    }
    if !(*state).cell_source_valid {
      (*state).cell_source = vec3f(0.0);
      if media.extinction > 1e-5 {
        (*state).cell_source = cloud_source(origin + direction * (*state).cell_middle, (*state).phases,
          media, (*state).sunlight, (*state).skylight, (*state).cell_lod);
        // Diagnostic anchor: one cloud source per nonempty density cell.
      }
      (*state).cell_source_valid = true;
    }
    let ds = min(end, (*state).air_end) - distance;
    if ds <= 0.0 { break; }
    if fog_enabled() {
      let h=fog_header();
      if h.control.w==0u && h.scattering.w>0.0 && length(fog_point-(h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0)))<h.height.z {
        let y=(origin+direction*distance).y-6360000.0;
        let average=fog_height_integral(y,direction.y,ds,h.height.x,h.height.y)/ds;
        fog.sigma=h.extinction.rgb*average;
        fog.source=h.scattering.rgb*average*fog_lighting(fog_point,direction,h.height.w);
      }
    }
    let middle = distance + .5 * ds;
    let weight = dot((*state).optics.transmittance, vec3f(.33333333)) * (1.0 - exp(-media.extinction * ds));
    (*state).weighted_depth += middle * weight;
    (*state).depth_weight += weight;
    (*state).optics = cloud_compose((*state).optics,
      cloud_step((*state).sigma_air + vec3f(media.extinction) + fog.sigma, (*state).air_source + (*state).cell_source + fog.source, ds));
    // Diagnostic anchor: joint optical substep.
    distance += ds;
  }
  if clear_pending {
    (*state).optics = cloud_compose((*state).optics, cloud_air(origin + direction * clear_start, origin + direction * distance, trans, scattering, higher, s));
    // Diagnostic anchor: clear run flush.
  }
}
fn cloud_advance(state: ptr<function, CloudRayState>, origin: vec3f, direction: vec3f, low: f32, high: f32,
  minimum_step: f32, footprint: f32, trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) {
  cloud_advance_limit(state, origin, direction, low, high, high, minimum_step, footprint, trans, scattering, higher, s);
}
fn cloud_integrate_span(origin: vec3f, direction: vec3f, low: f32, high: f32, steps: u32,
  trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) -> CloudOptics {
  var state = cloud_ray_state(direction);
  cloud_advance(&state, origin, direction, low, high, (high - low) / f32(max(steps, 1u)), 0.0, trans, scattering, higher, s);
  return state.optics;
}
fn cloud_segment_footprint(origin: vec3f, direction: vec3f, maximum: f32, footprint: f32,
  trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) -> CloudOptics {
  let intervals = cloud_transport_intervals(origin, direction, min(maximum, 200000.0));
  var state = cloud_ray_state(direction);
  var last = 0.0;
  for (var i = 0u; i < intervals.count; i++) {
    let range = intervals.ranges[i];
    state.optics = cloud_compose(state.optics, cloud_air(origin + direction * last, origin + direction * range.x, trans, scattering, higher, s));
    state.air_end = -1.0;
    cloud_advance(&state, origin, direction, range.x, range.y, max(50.0, intervals.length / 494.0), footprint, trans, scattering, higher, s);
    last = range.y;
    if all(state.optics.transmittance <= vec3f(.001)) { return state.optics; }
  }
  return cloud_compose(state.optics, cloud_air(origin + direction * last, origin + direction * maximum, trans, scattering, higher, s));
}
fn cloud_segment(origin: vec3f, direction: vec3f, maximum: f32,
  trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) -> CloudOptics {
  return cloud_segment_footprint(origin, direction, maximum, 0.0, trans, scattering, higher, s);
}
fn cloud_checkpoint_distance(intervals: CloudIntervals, index: u32) -> f32 {
  if intervals.count == 0u { return 0.0; }
  let base = 32u / intervals.count;
  let remainder = 32u % intervals.count;
  var at = index;
  for (var i = 0u; i < intervals.count; i++) {
    let count = base + select(0u, 1u, i < remainder);
    if at < count {
      return mix(intervals.ranges[i].x, intervals.ranges[i].y, f32(at) / f32(count - 1u));
    }
    at -= count;
  }
  return intervals.ranges[intervals.count - 1u].y;
}
`;

/** Takram structuredSampling.glsl scoped port (MIT). */
export const CLOUD_STRUCTURED_SAMPLING_WGSL = /* wgsl */ `
fn cloud_structure(direction:vec3f)->vec3f {
 let a=.85065080835204;let b=.5257311121191336;
 let absolute=abs(direction);let k=.6180339887498948;let k2=.38196601125010515;
 var vertices=array<vec3f,3>(select(vec3f(-b,0.0,a),vec3f(a,b,0.0),dot(absolute,vec3f(1.0,k2,-k))>0.0),
  select(vec3f(a,-b,0.0),vec3f(0.0,a,b),dot(absolute,vec3f(-k,1.0,k2))>0.0),
  select(vec3f(0.0,a,-b),vec3f(b,0.0,a),dot(absolute,vec3f(k2,-k,1.0))>0.0));
 let octant=select(vec3f(1.0),vec3f(-1.0),direction<vec3f(0.0));
 for(var i=0u;i<3u;i++){vertices[i]*=octant;}
 let base=vec3f(.5,.5,1.0);
 for(var i=0u;i<3u;i++){for(var j=0u;j<2u;j++){if dot(vertices[j],base)>dot(vertices[j+1u],base){let v=vertices[j];vertices[j]=vertices[j+1u];vertices[j+1u]=v;}}}
 let weights=exp(vec3f(dot(vertices[0],direction),dot(vertices[1],direction),dot(vertices[2],direction))*40.0);
 let normalized=weights/(weights.x+weights.y+weights.z);
 if .5<normalized.x{return vertices[0];}if .5<normalized.x+normalized.y{return vertices[1];}return vertices[2];
}
fn cloud_strata(origin:vec3f,direction:vec3f,sample_period:f32)->vec2f {
 let normal=cloud_structure(direction);let cosine=dot(direction,normal);
 let size=sample_period/max(abs(cosine),1e-5);
 var offset=-(dot(origin,normal)-floor(dot(origin,normal)/sample_period)*sample_period)/cosine;
 if offset<0.0 {offset+=size;}return vec2f(offset,size);
}
`;
