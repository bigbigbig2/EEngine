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
  wind: vec4f, // wind x/z (m/s), shape noise tile (m), detail noise tile (m)
  layers: array<vec4f, 3>, // altitude, top, density scale, shape amount
  details: array<vec4f, 3>, // detail amount, weather exponent, height bias, filter width
  profiles: array<vec4f, 3>, // exp term/exponent/linear/constant
  anchor: vec4f,
  light_x: vec4f,
  light_y: vec4f,
  light_z: vec4f,
  extents: vec4f,
  reserved: vec4f, // physical source flag, edge warp amplitude (m), edge warp tile (m), sharp upsample flag
  padding: vec4f, // view march density step, wind stretch, lighting step, height shear (m per km)
  cascade_anchors: array<vec4f, 3>,
  cumulus: array<vec4f, 3>, // cumulus flag, base ramp, cloud-top variation, top roundness exponent
  lighting: vec4f, // self-shadow steps (<=2 = original), self-shadow distance (m), sky occlusion, footprint filter (0 = original)
  noise_a: array<vec4f, 3>, // per-layer shape tile, detail tile, wind stretch, height shear
  noise_b: array<vec4f, 3>, // per-layer warp amplitude, warp tile, override flag, unused
  temporal: vec4f, // view march jitter mode, history sample cap, unused, cubic upsample sharpness
  composite: vec4f, // upscaler reactive scale of cloud opacity, unused x3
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
  // Factor the radial difference before squaring. Subtracting two ~4e13
  // values loses metre-scale height and flips tangent shell classification.
  let radial = length(origin);
  let c = (radial - radius) * (radial + radius);
  let discriminant = b * b - c;
  if discriminant < 0.0 { return vec2f(1e30, -1e30); }
  let h = sqrt(discriminant);
  return vec2f(-b - h, -b + h);
}
struct CloudIntervals { ranges: array<vec2f, 7>, count: u32, length: f32 }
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
// Lighting probes far from the shaded point skip the erosion detail noise.
var<private> cloud_detail_off: bool = false;
// World metres covered by one view-ray cloud pixel at the current cell (0 = unknown).
var<private> cloud_footprint_m: f32 = 0.0;
// Converts the caller's footprint argument (2 / width) to radians per pixel;
// the view cloud pass sets it from the projection, other callers keep 1.
var<private> cloud_footprint_scale: f32 = 1.0;
// Mip level that keeps one noise texel no smaller than lighting.w pixel footprints.
fn cloud_noise_mip(lod: f32, tile: f32, texels: f32) -> f32 {
  let k = cloud_parameters.lighting.w;
  if k <= 0.0 || cloud_footprint_m <= 0.0 { return max(0.0, lod); }
  return max(max(0.0, lod), log2(max(cloud_footprint_m * k * texels / tile, 1.0)));
}
fn cloud_remap(value: f32, low: f32, high: f32) -> f32 {
  return clamp((value - low) / max(high - low, 1e-6), 0.0, 1.0);
}
fn cloud_media_selected(planet: vec3f, lod: f32, selected: u32) -> CloudMedia {
  let p = cloud_parameters;
  var result: CloudMedia;
  if p.control.x == 0.0 { return result; }
  let height = length(planet) - 6360000.0;
  var in_shell = false;
  for (var i = 0u; i < 3u; i++) {
    in_shell = in_shell || (p.layers[i].z > 0.0 && height >= p.layers[i].x && height <= p.layers[i].y);
  }
  if !in_shell { return result; }
  let wind = p.wind.xy * p.control.z;
  let local = planet - vec3f(0.0, 6360000.0, 0.0);
  let uv = (local.xz - wind) / 100000.0;
  let weather = textureSampleLevel(cloud_weather, cloud_sampler, uv, 0.0).rgb;
  var density = vec3f(0.0);
  var fraction = vec3f(0.0);
  var cover = vec3f(0.0);
  var gradient = vec3f(0.0);
  for (var i = 0u; i < 3u; i++) {
    if selected < 3u && selected != i { continue; }
    let l = p.layers[i]; let detail = p.details[i];
    fraction[i] = cloud_remap(height, l.x, l.y);
    if height < l.x || height > l.y { continue; }
    if p.cumulus[i].x > .5 {
      // Cumulus: local weather coverage decides both presence and cloud-top
      // height (small puffs stay low, large cells tower). The vertical
      // gradient ramps up quickly over a flat base and rounds off at the top.
      let cu = p.cumulus[i];
      let c = cloud_remap(pow(weather[i], detail.y), 1.0 - p.control.y, 1.0 - p.control.y + detail.w);
      if c <= 0.0 { continue; }
      let top = mix(1.0 - cu.z, 1.0, c);
      let h = fraction[i] / max(top, 1e-3);
      if h >= 1.0 { continue; }
      fraction[i] = h;
      cover[i] = c;
      gradient[i] = cloud_remap(h, 0.0, max(cu.y, 1e-3)) * (1.0 - pow(h, max(cu.w, .5)));
      density[i] = c * gradient[i];
      continue;
    }
    let biased = pow(fraction[i], detail.z);
    let cap = 1.0 - pow(clamp(biased * 2.0 - 1.0, -1.0, 1.0), 2.0);
    let factor = 1.0 - p.control.y * cap;
    density[i] = cloud_remap(mix(pow(weather[i], detail.y), 1.0, detail.w), factor, factor + detail.w);
  }
  if all(density <= vec3f(1e-5)) { return result; }
  // Noise tiles in metres; zero (unpacked) keeps the original 20 km / 2.5 km.
  var shape_tile = select(20000.0, p.wind.z, p.wind.z > 0.0);
  var detail_tile = select(2500.0, p.wind.w, p.wind.w > 0.0);
  var stretch = p.padding.y;
  var shear_m = p.padding.w;
  var warp_amount = p.reserved.y;
  var warp_tile = select(8000.0, p.reserved.z, p.reserved.z > 0.0);
  // A layer with its own noise settings (noise_b.z) replaces the shared ones
  // inside its shell, so tuning one layer's shape leaves the others intact.
  for (var i = 0u; i < 3u; i++) {
    if selected < 3u && selected != i { continue; }
    let l = p.layers[i];
    if p.noise_b[i].z > .5 && l.z > 0.0 && height >= l.x && height <= l.y {
      shape_tile = p.noise_a[i].x; detail_tile = p.noise_a[i].y;
      stretch = p.noise_a[i].z; shear_m = p.noise_a[i].w;
      warp_amount = p.noise_b[i].x; warp_tile = p.noise_b[i].y;
      break;
    }
  }
  var drift = local - vec3f(wind.x, 0.0, wind.y);
  // Wind-aligned shaping; every default is off and reproduces isotropic noise.
  // Shear slants cells downwind with altitude, warp distorts edges with
  // low-frequency detail noise, stretch elongates cells along the wind.
  let wind_length = length(p.wind.xy);
  let wind_dir = select(vec2f(1.0, 0.0), p.wind.xy / max(wind_length, 1e-6), wind_length > 1e-3);
  let shear = wind_dir * (shear_m * height * .001);
  drift = vec3f(drift.x + shear.x, drift.y, drift.z + shear.y);
  if warp_amount > 0.0 {
    let warp_a = textureSampleLevel(cloud_detail, cloud_sampler, drift / warp_tile, 0.0).r;
    let warp_b = textureSampleLevel(cloud_detail, cloud_sampler, drift / warp_tile + vec3f(.37, .11, .73), 0.0).r;
    drift = vec3f(drift.x + (warp_a - .5) * 2.0 * warp_amount, drift.y, drift.z + (warp_b - .5) * 2.0 * warp_amount);
  }
  if stretch > 1.0 {
    let across_dir = vec2f(-wind_dir.y, wind_dir.x);
    let xz = wind_dir * (dot(drift.xz, wind_dir) / stretch) + across_dir * dot(drift.xz, across_dir);
    drift = vec3f(xz.x, drift.y, xz.y);
  }
  let shape_position = drift / shape_tile;
  let shape = textureSampleLevel(cloud_shape, cloud_sampler, shape_position, cloud_noise_mip(lod, shape_tile, 128.0)).r;
  // Footprint filter: erosion detail finer than a cloud pixel aliases into
  // shimmer, so pick its mip from the pixel footprint and fade it out once it
  // is fully averaged (mip 2.5 -> 4).
  let detail_mip = cloud_noise_mip(lod, detail_tile, 32.0);
  let footprint_fade = select(1.0, 1.0 - smoothstep(2.5, 4.0, detail_mip), p.lighting.w > 0.0 && cloud_footprint_m > 0.0);
  var detail_noise = 0.0;
  // Classic layers erode only near (lod < 1); cumulus fades erosion out to lod 2.5.
  let any_cumulus = p.cumulus[0].x > .5 || p.cumulus[1].x > .5 || p.cumulus[2].x > .5;
  if lod < select(1.0, 2.5, any_cumulus) && !cloud_detail_off {
    detail_noise = textureSampleLevel(cloud_detail, cloud_sampler, drift / detail_tile, detail_mip).r;
  }
  for (var i = 0u; i < 3u; i++) {
    if selected < 3u && selected != i { continue; }
    let d = p.details[i]; let profile = p.profiles[i];
    if p.cumulus[i].x > .5 {
      if cover[i] <= 0.0 { continue; }
      // Coverage-gated shape: density grows gradually into the cloud core
      // instead of saturating (no x2 clamp), so cells are not solid blocks.
      let s = mix(1.0, shape, p.layers[i].w);
      var base = cloud_remap(s * gradient[i], 1.0 - cover[i], 1.0) * cover[i];
      // Erosion: wispy at the base, billowy towards the top, faded with distance.
      let fade = select((1.0 - smoothstep(1.0, 2.5, lod)) * footprint_fade, 0.0, cloud_detail_off);
      let erosion = mix(detail_noise, 1.0 - detail_noise, saturate(fraction[i] * 3.0)) * d.x * .5 * fade;
      base = cloud_remap(base, erosion, 1.0);
      let shaped = profile.x * exp(profile.y * fraction[i]) + profile.z * fraction[i] + profile.w;
      density[i] = clamp(base * p.layers[i].z * shaped, 0.0, 1.0);
      continue;
    }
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
// Toward-sun optical depth near the shaded point. lighting.x <= 2 keeps the
// original 2 samples over 150 m. More steps cover lighting.y metres with
// doubling lengths (Nubis-style), so each cell self-shadows across its own
// volume; steps beyond the third skip erosion detail. The solar shadow map
// continues from the covered distance.
fn cloud_sun_tau(position: vec3f, lod: f32) -> vec2f {
  let p = cloud_parameters;
  let count = u32(max(p.lighting.x, 0.0));
  if count <= 2u { return cloud_local_tau(position, p.sun_scattering.xyz, 2u, lod); }
  let total = select(1200.0, p.lighting.y, p.lighting.y > 0.0);
  var step = total / (exp2(f32(count)) - 1.0); var distance = 0.0; var tau = 0.0;
  for (var i = 0u; i < count; i++) {
    cloud_detail_off = i >= 3u;
    tau += cloud_extinction(position + p.sun_scattering.xyz * (distance + .5 * step), lod) * step;
    distance += step; step *= 2.0;
  }
  cloud_detail_off = false;
  return vec2f(tau, distance);
}
fn cloud_source_light(position: vec3f, phases: array<f32, 8>, media: CloudMedia, sun: vec3f, sky: vec3f, lod: f32) -> vec3f {
  let p = cloud_parameters;
  let normal = normalize(position);
  let local = position - vec3f(0.0, 6360000.0, 0.0);
  let sun_segment = cloud_sun_tau(position, lod);
  let tau = sun_segment.x + cloud_solar_tau(local, sun_segment.y);
  var multiple = 0.0;
  var coefficient = 1.0;
  for (var i = 0u; i < 8u; i++) {
    multiple += coefficient * exp(-tau * coefficient) * phases[i];
    coefficient *= .5;
  }
  var radiance = sun * multiple;
  // Sky occlusion (lighting.z > 0): cloud above the point blocks sky light,
  // darkening bases and crevices while tops stay bright.
  var sky_visibility = 1.0;
  if p.lighting.z > 0.0 {
    cloud_detail_off = true;
    let up = cloud_extinction(position + normal * 150.0, lod) * 300.0 +
      cloud_extinction(position + normal * 500.0, lod) * 400.0;
    cloud_detail_off = false;
    sky_visibility = exp(-up * p.lighting.z);
  }
  if lod < .5 {
    var ground_tau = 0.0;
    if p.lighting.z > 0.0 {
      ground_tau = cloud_extinction(position - normal * 150.0, lod) * 300.0;
    } else {
      ground_tau = cloud_local_tau(position, -normal, 3u, lod).x;
    }
    let ground = .3 * .3183098861837907 * (sky + (1.0 - p.control.y) * sun * max(dot(normal, p.sun_scattering.xyz), 0.0));
    radiance += ground * exp(-ground_tau) * .07957747154594767;
  }
  let gradient = dot(media.height * .5 + .5, media.weight);
  radiance += sky * (.07957747154594767 * gradient * sky_visibility);
  return radiance;
}
// Local density factor of the in-scattered source; cheap, evaluated per cell.
fn cloud_source_density(media: CloudMedia) -> f32 {
  return media.scattering * (1.0 - .8 * exp(-media.extinction * 150.0));
}
fn cloud_source(position: vec3f, phases: array<f32, 8>, media: CloudMedia, sun: vec3f, sky: vec3f, lod: f32) -> vec3f {
  return cloud_source_light(position, phases, media, sun, sky, lod) * cloud_source_density(media);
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
  // Insert the fog support into the sorted cloud intervals without turning
  // empty gaps between shells into density work. Six cloud spans plus one fog.
  var ranges: array<vec2f, 7>;
  var count = 0u;
  var inserted = false;
  for (var i = 0u; i < result.count; i++) {
    if !inserted && low < result.ranges[i].x {
      ranges[count] = vec2f(low, high);
      count++;
      inserted = true;
    }
    ranges[count] = result.ranges[i];
    count++;
  }
  if !inserted { ranges[count] = vec2f(low, high); count++; }
  result.count = 0u;
  result.length = 0.0;
  for (var i = 0u; i < count; i++) {
    let span = ranges[i];
    if result.count > 0u && span.x <= result.ranges[result.count - 1u].y {
      result.ranges[result.count - 1u].y = max(result.ranges[result.count - 1u].y, span.y);
    } else {
      result.ranges[result.count] = span;
      result.count++;
    }
  }
  for (var i = 0u; i < result.count; i++) {
    result.length += result.ranges[i].y - result.ranges[i].x;
  }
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
  light_end: f32,
  cell_light: vec3f,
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
  // Ground intersection belongs to the complete ray. Reclassifying rounded
  // macro endpoints near a tangent can alternate the two LUT hemispheres.
  let ray_start = origin * .001;
  let ground = atmosphere_ground(length(ray_start), dot(ray_start, direction) / length(ray_start));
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
  let t = atmosphere_transmittance_ratio(transmission_start, transmission_end, r, mu, distance * .001, ground);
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
// Fixed macro profile: one RGB endpoint pair per 200..1600m macro.
// Density/source cells are independent; this intentionally trades sub-macro
// atmospheric variation for bounded LUT work. No adaptive trial tree.
fn cloud_select_air(state: ptr<function, CloudRayState>, origin: vec3f, direction: vec3f,
  low: f32, limit: f32, trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) {
  let radial = abs(dot(normalize(origin + direction * low), direction));
  let width = min(1600.0, max(200.0, 200.0 / max(radial, .125)));
  let high = min(limit, low + width);
  let needs_refinement = false;
  // Diagnostic anchor: every attempted candidate includes both endpoints.
  cloud_update_air(state, origin, direction, low, high, trans, scattering, higher, s);
  // Diagnostic anchor: accepted macro; unconverged leaves remain explicit.
}
// View-ray march controls. Other integrators (IBL, fog, shadows, endpoints)
// keep the defaults, which reproduce the original single step exactly.
// cloud_march_step_scale scales the density cell length. The remapped density
// (coverage / erosion thresholds) has edges far sharper than the ~130 m cells
// at cloud distance, which undersample them into iso-distance (wood-grain)
// bands; only a finer density step removes them (midpoint-vs-linear
// reconstruction and noise prefiltering were measured and do not). cloud_light_step_scale sets how far one in-scattering
// light evaluation (sun + ground secondary samples, solar shadow) is reused:
// light varies far more slowly than density, and is the costly part.
var<private> cloud_march_step_scale: f32 = 1.0;
var<private> cloud_light_step_scale: f32 = 1.0;
// View-ray march jitter in (0, 1]: first cell after each shell boundary is this
// fraction of the nominal step. 0 = off (all non-view callers).
var<private> cloud_march_offset: f32 = 0.0;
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
      var nominal = max(minimum_step, min(1000.0, 50.0 + .01 * distance) * cloud_march_step_scale);
      if fog_enabled() {
        let h=fog_header();
        let camera=h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0);
        let radial_distance = length(origin + direction * distance - camera);
        if radial_distance < h.domain.y && h.control.w > 0u {
          // Resolve sun visibility variation across the near incident grid;
          // analytic far-height fog does not impose this finer light rate.
          nominal = min(nominal, clamp(radial_distance * .04, 8.0, 64.0));
        } else if radial_distance < h.height.z {
          nominal = min(nominal, max(.25, h.height.z / 24.0));
        }
      }
      if distance >= (*state).cell_boundary {
        (*state).cell_boundary = cloud_next_boundary(origin, direction, distance, domain_end);
        if cloud_march_offset > 0.0 { nominal *= cloud_march_offset; }
      }
      (*state).cell_end = min(distance + nominal, (*state).cell_boundary);
      (*state).cell_middle = .5 * (distance + (*state).cell_end);
      (*state).cell_lod = max(0.0, log2(max((*state).cell_middle * footprint / 100.0, 1.0)));
      cloud_footprint_m = (*state).cell_middle * footprint * cloud_footprint_scale;
      (*state).cell_media = cloud_media(origin + direction * (*state).cell_middle, (*state).cell_lod);
      (*state).cloud_hit = (*state).cloud_hit || (*state).cell_media.extinction > 0.0;
      (*state).cell_source_valid = false;
      // Diagnostic anchor: one density cell, independent of optical splits.
    }
    let media = (*state).cell_media;
    let end = min(high, (*state).cell_end);
    let fog_point=origin+direction*(.5*(distance+end));
    var fog=FogValue(vec3f(0.0),vec3f(0.0));
    var incident: FogIncident;
    if fog_enabled() {
      // The current incident grid already contains BSM, VSM and local lights.
      // Only the analytic far-height domain needs a low-frequency LUT update.
      let projected = fog_project(fog_point);
      if fog_header().control.w == 0u || projected.z < 0.0 || projected.z >= fog_header().domain.y ||
          any(projected.xy < vec2f(0.0)) || any(projected.xy > vec2f(1.0)) {
        fog_update_incident(fog_point, trans, s);
        let h = fog_header();
        let solar = cloud_solar_world((fog_point - vec3f(0.0, 6360000.0, 0.0)) / h.domain.z);
        incident = FogIncident(fog_incident_sun * solar * h.sun.w, fog_incident_sky, vec3f(0.0));
      } else {
        incident = fog_incident_at(projected);
      }
      fog = fog_world_value_incident(fog_point, direction, incident);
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
        // Reuse the light of a nearby cell only when the lighting step is
        // coarser than the density step; defaults evaluate it every cell.
        let reuse = cloud_light_step_scale > cloud_march_step_scale && distance < (*state).light_end;
        if !reuse {
          (*state).cell_light = cloud_source_light(origin + direction * (*state).cell_middle, (*state).phases,
            media, (*state).sunlight, (*state).skylight, (*state).cell_lod);
          (*state).light_end = distance + max(minimum_step, min(1000.0, 50.0 + .01 * distance) * cloud_light_step_scale);
        }
        (*state).cell_source = (*state).cell_light * cloud_source_density(media);
        // Diagnostic anchor: one cloud source per nonempty density cell.
      }
      (*state).cell_source_valid = true;
    }
    let ds = min(end, (*state).air_end) - distance;
    if ds <= 0.0 { break; }
    if fog_enabled() {
      let h = fog_header();
      let camera = h.camera[3].xyz * h.domain.z + vec3f(0.0, 6360000.0, 0.0);
      if h.scattering.w > 0.0 && length(fog_point - camera) < h.height.z {
        let y = (origin + direction * distance).y - 6360000.0;
        let sampled = exp(clamp(-h.height.y * (fog_point.y - 6360000.0 - h.height.x), -60.0, 60.0));
        let average = fog_height_integral(y, direction.y, ds, h.height.x, h.height.y) / ds;
        let height_light = incident.sky + incident.local + incident.sun * fog_phase(dot(direction, h.sun.xyz), h.height.w);
        fog.sigma += h.extinction.rgb * (average - sampled);
        fog.source += h.scattering.rgb * (average - sampled) * height_light;
        fog.sigma = max(fog.sigma, vec3f(0.0));
        fog.source = max(fog.source, vec3f(0.0));
      }
    }
    let middle = distance + .5 * ds;
    let weight = dot((*state).optics.transmittance, vec3f(.33333333)) * (1.0 - exp(-(media.extinction + dot(fog.sigma, vec3f(.33333333))) * ds));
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
