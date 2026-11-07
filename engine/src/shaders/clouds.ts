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
${CLOUD_SOLAR_WGSL}
${solarOnly ? "" : CLOUD_DENSITY_WGSL + CLOUD_LIGHTING_WGSL}
`;
}

export const CLOUD_SOLAR_WGSL = /* wgsl */ `
fn cloud_read_shadow(position: vec3f, offset: f32, cascade: u32, texel_offset: vec2i) -> f32 {
  let p = cloud_parameters;
  let relative = position - p.anchor.xyz;
  let extent = p.extents[cascade];
  let uv = vec2f(dot(relative, p.light_x.xyz), dot(relative, p.light_y.xyz)) / (2.0 * extent) + .5;
  if any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) { return 0.0; }
  let size = vec2i(textureDimensions(cloud_shadow));
  let coord = clamp(vec2i(floor(uv * vec2f(size)-.5)) + texel_offset, vec2i(0), size - 1);
  let ray = position + vec3f(0.0,6360000.0,0.0);
  let top = max(max(p.layers[0].y, p.layers[1].y), p.layers[2].y);
  let to_top = cloud_sphere(ray, p.sun_scattering.xyz, 6360000.0 + top).y;
  let distance=max(0.0,to_top-offset);
  var result=0.0;
  for(var layer=0u;layer<3u;layer++) {
    let origin=ray+p.sun_scattering.xyz*max(0.0,to_top);
    let high=cloud_sphere(origin,-p.sun_scattering.xyz,6360000.0+p.layers[layer].y).x;
    let low=cloud_sphere(origin,-p.sun_scattering.xyz,6360000.0+p.layers[layer].x).x;
    let begin=max(0.0,high);let end=max(begin,low);
    let location=clamp((distance-begin)/max(end-begin,1e-5)*8.0,0.0,8.0);
    let first=textureLoad(cloud_shadow,coord,i32((cascade*3u+layer)*2u),0);
    let second=textureLoad(cloud_shadow,coord,i32((cascade*3u+layer)*2u+1u),0);
    let node=u32(floor(location));
    var before=0.0;var after=0.0;
    if node>0u {let n=node-1u;before=select(first[n%4u],second[n%4u],n>=4u);}
    if node<8u {after=select(first[node%4u],second[node%4u],node>=4u);}else{after=before;}
    result+=mix(before,after,fract(location));
  }
  return result;
}
// Position is Y-up metres, matching the density field and shadow anchor.
fn cloud_filtered_shadow(position:vec3f,offset:f32,cascade:u32)->f32 {
  let p=cloud_parameters;
  let relative=position-p.anchor.xyz;
  let uv=vec2f(dot(relative,p.light_x.xyz),dot(relative,p.light_y.xyz))/(2.0*p.extents[cascade])+.5;
  let fraction=fract(uv*vec2f(textureDimensions(cloud_shadow))-.5);
  var tau=0.0;
  for(var i=0u;i<4u;i++) {
    let pixel=vec2i(i32(i&1u),i32(i>>1u));
    let weight=select(1.0-fraction.x,fraction.x,(i&1u)!=0u)*select(1.0-fraction.y,fraction.y,(i>>1u)!=0u);
    tau+=cloud_read_shadow(position,offset,cascade,pixel)*weight;
  }
  return tau;
}
fn cloud_solar_tau(position: vec3f, offset: f32) -> f32 {
  let p = cloud_parameters;
  if p.control.x == 0.0 { return 0.0; }
  let relative = position - p.anchor.xyz;
  let distance = max(abs(dot(relative, p.light_x.xyz)), abs(dot(relative, p.light_y.xyz)));
  var cascade = 2u;
  for (var i = 0u; i < 3u; i++) { if distance < p.extents[i] * .9 { cascade = i; break; } }
  var tau=cloud_filtered_shadow(position,offset,cascade);
  if cascade<2u {
    let transition=smoothstep(p.extents[cascade]*.8,p.extents[cascade]*.9,distance);
    if transition>0.0 {
      tau=mix(tau,cloud_filtered_shadow(position,offset,cascade+1u),transition);
    }
  }
  return tau;
}
fn cloud_solar_world(world: vec3f) -> f32 {
  return exp(-cloud_solar_tau(world * (cloud_parameters.control.w * 1000.0), 0.0));
}
`;

export const CLOUD_DENSITY_WGSL = /* wgsl */ `
struct CloudMedia { scattering: f32, extinction: f32, weight: vec3f, height: vec3f }
fn cloud_remap(value: f32, low: f32, high: f32) -> f32 {
  return clamp((value - low) / max(high - low, 1e-6), 0.0, 1.0);
}
fn cloud_media(planet: vec3f, lod: f32) -> CloudMedia {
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
  let detail_noise = textureSampleLevel(cloud_detail, cloud_sampler, shape_position * 8.0, max(0.0, lod)).r;
  for (var i = 0u; i < 3u; i++) {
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
    tau += cloud_media(origin + direction * (distance + .5 * step), lod).extinction * step;
    distance += step; step *= 2.0;
  }
  return vec2f(tau, distance);
}
fn cloud_source(position: vec3f, direction: vec3f, media: CloudMedia, sun: vec3f, sky: vec3f, lod: f32) -> vec3f {
  let p = cloud_parameters;
  let normal = normalize(position);
  let local = position - vec3f(0.0, 6360000.0, 0.0);
  let sun_segment = cloud_local_tau(position, p.sun_scattering.xyz, 2u, lod);
  let tau = sun_segment.x + cloud_solar_tau(local, sun_segment.y);
  var radiance = sun * cloud_multiple(tau, dot(direction, p.sun_scattering.xyz));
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
export const CLOUD_TRANSPORT_WGSL = /* wgsl */ `
fn cloud_air(start: vec3f, end: vec3f, trans: texture_2d<f32>, scattering: texture_3d<f32>,
  higher: texture_3d<f32>, s: sampler) -> CloudOptics {
  let p = cloud_parameters;
  let result = atmosphere_to_point(start * .001, end * .001, p.sun_scattering.xyz, trans, scattering, higher, s);
  return CloudOptics(max(result.inscattering, vec3f(0.0)), clamp(result.transmittance, vec3f(0.0), vec3f(1.0)));
}
fn cloud_integrate_span(origin: vec3f, direction: vec3f, low: f32, high: f32, steps: u32,
  trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) -> CloudOptics {
  var result = cloud_identity();
  if high <= low { return result; }
  let ds = (high - low) / f32(max(1u, steps));
  for (var i = 0u; i < steps; i++) {
    let start = origin + direction * (low + f32(i) * ds);
    let end = start + direction * ds;
    let point = (start + end) * .5;
    let air = cloud_air(start, end, trans, scattering, higher, s);
    let sigma_air = -log(max(air.transmittance, vec3f(1e-20))) / ds;
    let air_source = select(air.luminance / ds,
      air.luminance * sigma_air / max(1.0 - air.transmittance, vec3f(1e-20)), sigma_air > vec3f(1e-7));
    let lod = max(0.0, log2(max(ds / 100.0, 1.0)));
    let media = cloud_media(point, lod);
    var source = air_source;
    if media.extinction > 1e-5 {
      let p = cloud_parameters;
      let radius = max(length(point) * .001, ATMOSPHERE_BOTTOM_RADIUS);
      let cosine = dot(normalize(point), p.sun_scattering.xyz);
      let radius_clamped=clamp(radius,ATMOSPHERE_BOTTOM_RADIUS,ATMOSPHERE_TOP_RADIUS);
      let horizon_sin=ATMOSPHERE_BOTTOM_RADIUS/radius_clamped;
      let horizon_cos=-sqrt(max(1.0-horizon_sin*horizon_sin,0.0));
      let sunlight=p.irradiance_absorption.rgb*textureSampleLevel(trans,s,atmosphere_transmittance_uv(radius_clamped,cosine),0.0).rgb*
        smoothstep(-horizon_sin*.004675,horizon_sin*.004675,cosine-horizon_cos)*
        vec3f(98242.786222,69954.398112,66475.012354)*ATMOSPHERE_LUMINANCE_SCALE;
      let irradiance_uv=vec2f(atmosphere_unit_coord(cosine*.5+.5,64.0),atmosphere_unit_coord((radius_clamped-6360.0)/60.0,16.0));
      let sky=textureSampleLevel(cloud_irradiance,s,irradiance_uv,0.0).rgb*
        ATMOSPHERE_SKY_RADIANCE_TO_LUMINANCE*ATMOSPHERE_LUMINANCE_SCALE*6.283185307179586;
      source += cloud_source(point, direction, media, sunlight, sky, lod);
    }
    result = cloud_compose(result, cloud_step(sigma_air + vec3f(media.extinction), source, ds));
    if all(result.transmittance <= vec3f(.001)) { break; }
  }
  return result;
}
fn cloud_segment(origin: vec3f, direction: vec3f, maximum: f32,
  trans: texture_2d<f32>, scattering: texture_3d<f32>, higher: texture_3d<f32>, s: sampler) -> CloudOptics {
  let intervals = cloud_intervals(origin, direction, min(maximum, 200000.0), cloud_parameters);
  var result = cloud_identity(); var last = 0.0; var used = 0u;
  for (var i = 0u; i < intervals.count; i++) {
    let range = intervals.ranges[i];
    result = cloud_compose(result, cloud_air(origin + direction * last, origin + direction * range.x, trans, scattering, higher, s));
    // Donor's nominal 50m primary spacing; stretch only when the complete
    // admitted path would exceed500 samples. Thin layers do not pay500 steps.
    let budget = min(494.0, max(1.0, ceil(intervals.length / 50.0)));
    let steps = max(1u, u32(ceil(budget * (range.y - range.x) / max(intervals.length, 1.0))));
    used += steps;
    result = cloud_compose(result, cloud_integrate_span(origin, direction, range.x, range.y, steps, trans, scattering, higher, s));
    last = range.y;
    if all(result.transmittance <= vec3f(.001)) { return result; }
  }
  return cloud_compose(result, cloud_air(origin + direction * last, origin + direction * maximum, trans, scattering, higher, s));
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
