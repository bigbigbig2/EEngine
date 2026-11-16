/** Godot 4.5 876b2903 (MIT), volumetric_fog_process.glsl::HG / MODE_FOG.
 * RGB coefficients and finite box support are EEngine adaptations. */
export const FOG_CELL_VECTORS = 4;
export const FOG_GRID_PIXEL_SIZE = 16;
export const FOG_DEPTH_SLICES = 48;
export const FOG_LIGHTING_DISTANCE = 1500;

export const FOG_TYPES_WGSL = /* wgsl */ `
const FOG_CELL_VECTORS: u32 = ${FOG_CELL_VECTORS}u;
struct FogHeader {
  control: vec4u, // enabled, volumes, lights, complex
  height: vec4f, // base m, falloff /m, maximum m, g
  scattering: vec4f,
  extinction: vec4f,
  sun: vec4f, // direction, solar enabled
  irradiance: vec4f,
  grid: vec4u, // x,y,z, cells
  domain: vec4f, // near m, far m, world->m, shadow enabled
  camera: mat4x4f,
  inverse: mat4x4f,
  view: mat4x4f,
  offsets: vec4u, // volume, lights, coefficient, shadow constants
}
struct FogValue { sigma: vec3f, source: vec3f }
fn fog_phase(cosine: f32, g: f32) -> f32 {
  return .07957747154594767 * (1.0 - g*g) / pow(max(1e-6, 1.0+g*g-2.0*g*cosine), 1.5);
}
fn fog_height_integral(y: f32, dy: f32, distance: f32, base: f32, falloff: f32) -> f32 {
  let start = exp(clamp(-falloff*(y-base), -60.0, 60.0));
  let slope = falloff * dy;
  if abs(slope*distance) < .001 {
    let x = slope*distance;
    return start*distance*(1.0-.5*x+x*x/6.0);
  }
  return start*(1.0-exp(clamp(-slope*distance,-60.0,60.0)))/slope;
}
fn fog_beer(sigma: vec3f, source: vec3f, distance: f32) -> mat2x3f {
  let t=exp(-sigma*distance);
  let integral=select(vec3f(distance),(1.0-t)/max(sigma,vec3f(1e-20)),sigma>vec3f(1e-7));
  return mat2x3f(source*integral,t);
}
`;

/** The producer includes direct lighting helpers. Consumers read only the
 * shared incident grid and exact per-medium coefficients, with no VSM kernel. */
export function fogBindingsWgsl(group: number, shadows = true): string {
  const source = `
${FOG_TYPES_WGSL}
@group(${group}) @binding(34) var<storage,read> fog_words: array<vec4f>;
fn fog_header() -> FogHeader {
  return FogHeader(bitcast<vec4u>(fog_words[0]),fog_words[1],fog_words[2],fog_words[3],fog_words[4],fog_words[5],
    bitcast<vec4u>(fog_words[6]),fog_words[7],mat4x4f(fog_words[8],fog_words[9],fog_words[10],fog_words[11]),
    mat4x4f(fog_words[12],fog_words[13],fog_words[14],fog_words[15]),mat4x4f(fog_words[16],fog_words[17],fog_words[18],fog_words[19]),bitcast<vec4u>(fog_words[20]));
}
fn fog_enabled() -> bool { return bitcast<u32>(fog_words[0].x)!=0u; }
fn fog_box_interval(origin:vec3f,direction:vec3f,inverse:mat4x4f,maximum:f32)->vec2f {
  let p=(inverse*vec4f(origin-vec3f(0.0,6360000.0,0.0),1.0)).xyz;
  let d=(inverse*vec4f(direction,0.0)).xyz;
  var lo=0.0;var hi=maximum;
  for(var axis=0u;axis<3u;axis++) {
    if abs(d[axis])<1e-12 {if abs(p[axis])>.5 {return vec2f(1.0,0.0);} }
    else {let a=(-.5-p[axis])/d[axis];let b=(.5-p[axis])/d[axis];lo=max(lo,min(a,b));hi=min(hi,max(a,b));}
  }
  return vec2f(lo,hi);
}
fn fog_next_boundary(origin:vec3f,direction:vec3f,low:f32,high:f32)->f32 {
  if !fog_enabled() {return high;}
  let h=fog_header();var result=high;
  let camera=h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0);
  let delta=origin-camera;let projection=dot(delta,direction);
  let discriminant=projection*projection-dot(delta,delta)+h.height.z*h.height.z;
  if discriminant>0.0 {
    let enter=-projection-sqrt(discriminant);let exit=-projection+sqrt(discriminant);
    if enter>low {result=min(result,enter);}
    if exit>low {result=min(result,exit);}
  }
  for(var i=0u;i<h.control.y;i++) {
    let at=h.offsets.x+i*7u;
    let inv=mat4x4f(fog_words[at],fog_words[at+1u],fog_words[at+2u],fog_words[at+3u]);
    let hit=fog_box_interval(origin,direction,inv,high);
    if hit.y<=hit.x {continue;}
    if hit.x>low {result=min(result,hit.x);}
    if hit.y>low {result=min(result,hit.y);}
  }
  return result;
}
// Incident field is shared, phase remains per medium and query direction.
// The producer's finite light records use LightDatabase's exact attenuation.
fn fog_lighting(point:vec3f,direction:vec3f,g:f32)->vec3f {
  let h=fog_header();
  var light=fog_skylight(point);
  if h.sun.w>0.0 {
    light+=fog_sunlight(point)*fog_phase(dot(direction,h.sun.xyz),g)*cloud_solar_world((point-vec3f(0.0,6360000.0,0.0))/h.domain.z)*fog_geometry_visibility(point);
  }
  for(var i=0u;i<fog_light_count();i++) {
    let at=h.offsets.y+fog_light_index(i)*4u;
    let p=fog_words[at];let c=fog_words[at+1u];let d=fog_words[at+2u];let cone=fog_words[at+3u];
    let delta=p.xyz-point;let distance=length(delta);let incoming=delta/max(distance,1e-7);
    let surface=max(0.0,distance-p.w);
    var attenuation=1.0/pow(max(distance,max(p.w,.01*h.domain.z)),2.0);
    if c.w>0.0 {let normalized=surface/c.w;attenuation*=pow(clamp(1.0-pow(normalized,4.0),0.0,1.0),2.0);}
    if cone.z>0.0 {attenuation*=select(smoothstep(cone.x,cone.y,dot(incoming,-d.xyz)),select(0.0,1.0,dot(incoming,-d.xyz)>=cone.x),cone.x==cone.y);}
    light+=c.rgb*attenuation*fog_phase(dot(direction,incoming),g);
  }
  return light;
}
fn fog_density(point: vec3f) -> vec3f {
  let h = fog_header();
  let camera=h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0);
  if distance(point,camera)>h.height.z {return vec3f(0.0);}
  let world = point - vec3f(0.0, 6360000.0, 0.0);
  var sigma = vec3f(0.0);
  if h.scattering.w > 0.0 {
    sigma += h.extinction.rgb * exp(clamp(-h.height.y * (world.y - h.height.x), -60.0, 60.0));
  }
  for (var i = 0u; i < h.control.y; i++) {
    let at = h.offsets.x + i * 7u;
    let inverse = mat4x4f(fog_words[at], fog_words[at+1u], fog_words[at+2u], fog_words[at+3u]);
    let p = (inverse * vec4f(world, 1.0)).xyz;
    if any(abs(p) > vec3f(.5)) { continue; }
    let shape = fog_words[at+6u];
    let edge = min(min(.5-abs(p.x), .5-abs(p.y)), .5-abs(p.z));
    let fade = select(1.0, clamp(edge/max(shape.y, 1e-8), 0.0, 1.0), shape.y > 0.0);
    sigma += fog_words[at+5u].rgb * shape.x * fade;
  }
  return sigma;
}
fn fog_cell_point(id: vec3u) -> vec3f {
  let h = fog_header();
  let uv = (vec2f(id.xy) + .5) / vec2f(h.grid.xy);
  // Cell zero includes the camera-near interval, not an unwritten gap.
  let low = select(h.domain.x * pow(h.domain.y/h.domain.x, f32(id.z)/f32(h.grid.z)), 0.0, id.z == 0u);
  let high = h.domain.x * pow(h.domain.y/h.domain.x, f32(id.z+1u)/f32(h.grid.z));
  let near = h.inverse * vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0), 1.0, 1.0);
  let direction = normalize(near.xyz/near.w - h.camera[3].xyz);
  return h.camera[3].xyz*h.domain.z + vec3f(0.0,6360000.0,0.0) + direction*(.5*(low+high));
}
fn fog_solar_source(point:vec3f,direction:vec3f)->vec3f {
 let h=fog_header();if h.sun.w==0.0{return vec3f(0.0);}
 let position=point-vec3f(0.0,6360000.0,0.0);
 let solar=fog_sunlight(point)*cloud_solar_world(position/h.domain.z);var source=vec3f(0.0);
 if h.scattering.w>0.0 {source+=h.scattering.rgb*exp(clamp(-h.height.y*(position.y-h.height.x),-60.0,60.0))*fog_phase(dot(direction,h.sun.xyz),h.height.w);}
 for(var i=0u;i<h.control.y;i++){
  let at=h.offsets.x+i*7u;let inv=mat4x4f(fog_words[at],fog_words[at+1u],fog_words[at+2u],fog_words[at+3u]);let p=(inv*vec4f(point-vec3f(0.0,6360000.0,0.0),1.0)).xyz;
  if any(abs(p)>vec3f(.5)){continue;}
  let v=fog_words[at+4u];let shape=fog_words[at+6u];let edge=min(min(.5-abs(p.x),.5-abs(p.y)),.5-abs(p.z));
  let fade=select(1.0,clamp(edge/max(shape.y,1e-8),0.0,1.0),shape.y>0.0);
  source+=v.rgb*shape.x*fade*fog_phase(dot(direction,h.sun.xyz),v.w);
 }
 return source*solar;
}
fn fog_direct_value(point:vec3f,direction:vec3f)->FogValue {
  var result=FogValue(vec3f(0.0),vec3f(0.0));
  if !fog_enabled() {return result;}
  let h=fog_header();
  let camera=h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0);
  if distance(point,camera)>h.height.z {return result;}
  let local=point-vec3f(0.0,6360000.0,0.0);
  if h.scattering.w>0.0 {
    let density=exp(clamp(-h.height.y*(local.y-h.height.x),-60.0,60.0));
    result.sigma+=h.extinction.rgb*density;
    result.source+=h.scattering.rgb*density*fog_lighting(point,direction,h.height.w);
  }
  for(var i=0u;i<h.control.y;i++) {
    let at=h.offsets.x+i*7u;
    let inv=mat4x4f(fog_words[at],fog_words[at+1u],fog_words[at+2u],fog_words[at+3u]);
    let position=(inv*vec4f(point-vec3f(0.0,6360000.0,0.0),1.0)).xyz;
    if any(abs(position)>vec3f(.5)) {continue;}
    let scatter=fog_words[at+4u];let extinction=fog_words[at+5u];let shape=fog_words[at+6u];
    let fade=select(1.0,clamp(min(min(.5-abs(position.x),.5-abs(position.y)),.5-abs(position.z))/max(shape.y,1e-8),0.0,1.0),shape.y>0.0);
    let density=shape.x*fade;
    result.sigma+=extinction.rgb*density;
    result.source+=scatter.rgb*density*fog_lighting(point,direction,scatter.w);
  }
  return result;
}
fn fog_project(point:vec3f)->vec3f {
  let h=fog_header();let world=(point-vec3f(0.0,6360000.0,0.0))/h.domain.z;
  // inverse is inverse view-projection, view stores current view-projection.
  let clip=h.view*vec4f(world,1.0);
  let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5;
  let distance=length(point-(h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0)));
  return vec3f(uv, select(-distance, distance, clip.w > 0.0));
}
// Low-frequency incident lighting is independent of query direction. Preserve
// per-medium solar HG; local lamps deliberately use an isotropic profile.
struct FogIncident {
  sun: vec3f,
  sky: vec3f,
  local: vec3f,
}
fn fog_incident_at(projected: vec3f) -> FogIncident {
  let h = fog_header();
  if h.control.w == 0u || projected.z < 0.0 || projected.z >= h.domain.y ||
      any(projected.xy < vec2f(0.0)) || any(projected.xy > vec2f(1.0)) {
    return FogIncident(vec3f(0.0), vec3f(0.0), vec3f(0.0));
  }
  let z = clamp(log(max(projected.z, h.domain.x) / h.domain.x) /
    log(h.domain.y / h.domain.x) * f32(h.grid.z) - .5, 0.0, f32(h.grid.z - 1u));
  let position = clamp(vec3f(projected.xy * vec2f(h.grid.xy) - .5, z),
    vec3f(0.0), vec3f(h.grid.xyz - 1u));
  let base = vec3u(floor(position));
  let fraction = fract(position);
  var result: FogIncident;
  for (var tap = 0u; tap < 8u; tap++) {
    let offset = vec3u(tap & 1u, (tap >> 1u) & 1u, tap >> 2u);
    let cell = min(base + offset, h.grid.xyz - 1u);
    let weights = select(1.0 - fraction, fraction, offset != vec3u(0u));
    let weight = weights.x * weights.y * weights.z;
    let at = h.offsets.z + (cell.x + (cell.y + cell.z * h.grid.y) * h.grid.x) * FOG_CELL_VECTORS;
    result.sun += fog_words[at + 1u].rgb * weight;
    result.sky += fog_words[at + 2u].rgb * weight;
    result.local += fog_words[at + 3u].rgb * weight;
  }
  return result;
}
fn fog_incident(point: vec3f) -> FogIncident {
  let h = fog_header();
  let projected = fog_project(point);
  if h.control.w == 0u || projected.z < 0.0 || projected.z >= h.domain.y ||
      any(projected.xy < vec2f(0.0)) || any(projected.xy > vec2f(1.0)) {
    let solar = cloud_solar_world((point - vec3f(0.0, 6360000.0, 0.0)) / h.domain.z);
    return FogIncident(fog_sunlight(point) * solar * h.sun.w, fog_skylight(point), vec3f(0.0));
  }
  return fog_incident_at(projected);
}
fn fog_world_value_incident(point: vec3f, direction: vec3f, incident: FogIncident) -> FogValue {
  var result: FogValue;
  if !fog_enabled() { return result; }
  let h = fog_header();
  let camera = h.camera[3].xyz * h.domain.z + vec3f(0.0, 6360000.0, 0.0);
  if distance(point, camera) >= h.height.z { return result; }
  let cosine = dot(direction, h.sun.xyz);
  let local = point - vec3f(0.0, 6360000.0, 0.0);
  if h.scattering.w > 0.0 {
    let density = exp(clamp(-h.height.y * (local.y - h.height.x), -60.0, 60.0));
    result.sigma = h.extinction.rgb * density;
    result.source = h.scattering.rgb * density *
      (incident.sky + incident.local + incident.sun * fog_phase(cosine, h.height.w));
  }
  for (var i = 0u; i < h.control.y; i++) {
    let at = h.offsets.x + i * 7u;
    let inverse = mat4x4f(fog_words[at], fog_words[at + 1u], fog_words[at + 2u], fog_words[at + 3u]);
    let p = (inverse * vec4f(local, 1.0)).xyz;
    if any(abs(p) > vec3f(.5)) { continue; }
    let scattering = fog_words[at + 4u];
    let shape = fog_words[at + 6u];
    let edge = min(min(.5 - abs(p.x), .5 - abs(p.y)), .5 - abs(p.z));
    let fade = select(1.0, clamp(edge / max(shape.y, 1e-8), 0.0, 1.0), shape.y > 0.0);
    let density = shape.x * fade;
    result.sigma += fog_words[at + 5u].rgb * density;
    result.source += scattering.rgb * density *
      (incident.sky + incident.local + incident.sun * fog_phase(cosine, scattering.w));
  }
  return result;
}
fn fog_world_value(point: vec3f, direction: vec3f) -> FogValue {
  if !fog_enabled() { return FogValue(vec3f(0.0), vec3f(0.0)); }
  return fog_world_value_incident(point, direction, fog_incident(point));
}

fn fog_camera_prefix_available(maximum: f32) -> bool {
  if !fog_enabled() { return false; }
  let h = fog_header();
  return maximum <= h.domain.y && h.control.y == 0u && h.grid.w > 0u && fog_words[h.offsets.w].x == 1.0;
}
fn fog_camera_prefix(uv: vec2f, maximum: f32) -> mat2x3f {
  let h = fog_header();
  let position = clamp(uv * vec2f(h.grid.xy) - .5, vec2f(0.0), vec2f(h.grid.xy - 1u));
  let base = vec2u(floor(position));
  let fraction = fract(position);
  let normalized = log(max(maximum, h.domain.x) / h.domain.x) / log(h.domain.y / h.domain.x) * f32(h.grid.z);
  let node = min(u32(max(0.0, ceil(normalized) - 1.0)), h.grid.z - 1u);
  let high = h.domain.x * pow(h.domain.y / h.domain.x, f32(node + 1u) / f32(h.grid.z));
  let low = select(h.domain.x * pow(h.domain.y / h.domain.x, f32(node) / f32(h.grid.z)), 0.0, node == 0u);
  let segment = clamp((maximum - low) / max(high - low, 1e-5), 0.0, 1.0);
  var luminance = vec3f(0.0);
  var transmission = vec3f(0.0);
  for (var tap = 0u; tap < 4u; tap++) {
    let offset = vec2u(tap & 1u, tap >> 1u);
    let cell = min(base + offset, h.grid.xy - 1u);
    let weight2 = select(1.0 - fraction, fraction, offset != vec2u(0u));
    let weight = weight2.x * weight2.y;
    let at = h.offsets.w + 1u + (cell.x + (cell.y + node * h.grid.y) * h.grid.x) * 2u;
    var previous_l = vec3f(0.0);
    var previous_t = vec3f(1.0);
    if node > 0u {
      previous_l = fog_words[at - h.grid.x * h.grid.y * 2u].rgb;
      previous_t = fog_words[at - h.grid.x * h.grid.y * 2u + 1u].rgb;
    }
    let next_l = fog_words[at].rgb;
    let next_t = fog_words[at + 1u].rgb;
    let relative_t = clamp(next_t / max(previous_t, vec3f(1e-20)), vec3f(1e-20), vec3f(1.0));
    let partial_t = pow(relative_t, vec3f(segment));
    let ratio = select(vec3f(segment), (1.0 - partial_t) / max(1.0 - relative_t, vec3f(1e-20)), relative_t < vec3f(.99999));
    luminance += (previous_l + (next_l - previous_l) * ratio) * weight;
    transmission += previous_t * partial_t * weight;
  }
  return mat2x3f(luminance, transmission);
}
fn fog_camera_prefix_depth(uv: vec2f, maximum: f32) -> vec2f {
  let h = fog_header();
  let cell = min(vec2u(clamp(uv, vec2f(0.0), vec2f(1.0)) * vec2f(h.grid.xy)), h.grid.xy - 1u);
  let normalized = log(max(maximum, h.domain.x) / h.domain.x) / log(h.domain.y / h.domain.x) * f32(h.grid.z);
  let node = min(u32(max(0.0, ceil(normalized) - 1.0)), h.grid.z - 1u);
  let at = h.offsets.w + 1u + (cell.x + (cell.y + node * h.grid.y) * h.grid.x) * 2u;
  return vec2f(fog_words[at].w, fog_words[at + 1u].w);
}

`;
  if (!shadows) {
    return source;
  }
  // Consumers never embed the full VSM kernel or a per-step local-light loop.
  // Only the producer evaluates directional visibility and publishes incident.
  const lighting = source.indexOf("// Incident field is shared");
  const density = source.indexOf("fn fog_density");
  const direct = source.indexOf("fn fog_solar_source");
  const project = source.indexOf("fn fog_project");
  return source.slice(0, lighting) + source.slice(density, direct) + source.slice(project);
}

/** Shader producer/receiver ABI: header, support and density, no light dependency. */
export const FOG_DENSITY_QUERY_WGSL = (() => {
  const full = fogBindingsWgsl(0, false);
  const start = full.indexOf("fn fog_density");
  const end = full.indexOf("fn fog_solar_source");
  return full.slice(0, full.indexOf("// Incident field")) + full.slice(start, end);
})();
