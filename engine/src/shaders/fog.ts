import { vsmSamplingWgsl } from "./vsm_sampling.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../gpu/GpuVsmProjectionAbi.js";
/** Godot 4.5 876b2903 (MIT), volumetric_fog_process.glsl::HG / MODE_FOG.
 * RGB coefficients and finite box support are EEngine adaptations. */
export const FOG_TYPES_WGSL = /* wgsl */ `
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

/** One read-only transport publication. The packed producer publishes complete
 * volume/light records and camera coefficients; reflection recomputes phase. */
export function fogBindingsWgsl(group: number, shadows = true): string {
  return `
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
  return vec3f(uv, distance);
}
// Compare every admitted medium separately. Equal total RGB sigma does not
// prove equal phase/albedo when different overlapping volumes trade density.
fn fog_same_mixture(a:vec3f,b:vec3f)->bool {
  let h=fog_header();
  for(var i=0u;i<h.control.y;i++){
    let at=h.offsets.x+i*7u;
    let inverse=mat4x4f(fog_words[at],fog_words[at+1u],fog_words[at+2u],fog_words[at+3u]);
    let pa=(inverse*vec4f(a-vec3f(0.0,6360000.0,0.0),1.0)).xyz;
    let pb=(inverse*vec4f(b-vec3f(0.0,6360000.0,0.0),1.0)).xyz;
    let shape=fog_words[at+6u];
    let ea=min(min(.5-abs(pa.x),.5-abs(pa.y)),.5-abs(pa.z));
    let eb=min(min(.5-abs(pb.x),.5-abs(pb.y)),.5-abs(pb.z));
    let da=select(select(1.0,0.0,ea<0.0),clamp(ea/max(shape.y,1e-8),0.0,1.0),shape.y>0.0);
    let db=select(select(1.0,0.0,eb<0.0),clamp(eb/max(shape.y,1e-8),0.0,1.0),shape.y>0.0);
    if abs(da-db)>.01*max(max(da,db),1e-12){return false;}
  }
  return true;
}
fn fog_world_value(point:vec3f,direction:vec3f)->FogValue {
  if !fog_enabled() {return FogValue(vec3f(0.0),vec3f(0.0));}
  let h=fog_header();let p=fog_project(point);
  let camera_origin=h.camera[3].xyz*h.domain.z+vec3f(0.0,6360000.0,0.0);
  // Only the camera ray consumes camera-direction q. Arbitrary reflection or
  // out-of-domain query recomputes all per-medium phases in world space.
  if h.control.w>0u && p.z>=0.0 && p.z<h.domain.y &&
      all(p.xy>=vec2f(0.0)) && all(p.xy<vec2f(1.0)) && dot(normalize(point-camera_origin),direction)>.999999 {
    let cell=vec3u(vec2u(p.xy*vec2f(h.grid.xy)),u32(clamp(floor(log(p.z/h.domain.x)/log(h.domain.y/h.domain.x)*f32(h.grid.z)),0.0,f32(h.grid.z-1u))));
    let index=cell.x+(cell.y+cell.z*h.grid.y)*h.grid.x;
    let at=h.offsets.z+index*2u;
    let sigma = fog_density(point);
    if all(sigma == vec3f(0.0)) { return FogValue(vec3f(0.0),vec3f(0.0)); }
    let published = fog_words[at].rgb;
    // Material mixtures, very thin boxes and coefficient edges retain direct
    // evaluation instead of manufacturing source from an unrelated cell.
    if !fog_same_mixture(point,fog_cell_point(cell)) || any(abs(sigma-published) > .01*max(sigma,vec3f(1e-12))) { return fog_direct_value(point,direction); }
    return FogValue(sigma,fog_words[at+1u].rgb);
  }
  return fog_direct_value(point,direction);
}

${shadows ? fogShadowWgsl(group) : ""}
`;
}

/** Shader producer/receiver ABI: header, support and density, no light dependency. */
export const FOG_DENSITY_QUERY_WGSL = (() => {
  const full = fogBindingsWgsl(0, false);
  const start = full.indexOf("fn fog_density");
  const end = full.indexOf("fn fog_solar_source");
  return full.slice(0, full.indexOf("// Incident field")) + full.slice(start, end);
})();

function fogShadowWgsl(group: number): string {
  const vectors = VSM_PROJECTION_CONSTANT_BYTES / 16;
  let source = vsmSamplingWgsl(false, "point")
    .replace(
      "arrayLength(&vsm_sampling_descriptors)",
      "u32(fog_words[fog_header().offsets.w+" + vectors + "u].x)"
    )
    .replace("vsm_sampling_descriptors[index]", "fog_shadow_descriptor(index)");
  // Keep the existing surface VSM declarations independent in native forward.
  source = source
    .replace(/\bD3D_SAMPLE_POINT_POSITIONS\b/g, "FOG_D3D_SAMPLE_POINT_POSITIONS")
    .replace(/\bSPIRAL_OFFSETS\b/g, "FOG_SPIRAL_OFFSETS")
    .replace(/\bvsm_/g, "fog_vsm_")
    .replace(/\bVsm/g, "FogVsm")
    .replace(/\bVSM_/g, "FOG_VSM_")
    .replace(/\bGpuPrimitiveTypeTable\b/g, "FogShadowLight");
  return `
struct FogShadowLight {direction:vec3f}
var<private> fog_vsm_constants:FogVsmSamplingConstants;
@group(${group}) @binding(35) var fog_vsm_atlas_depth:texture_depth_2d;
@group(${group}) @binding(36) var fog_vsm_atlas_sampler:sampler;
${source}
fn fog_shadow_descriptor(index:u32)->FogVsmSamplingDescriptor {
 let h=fog_header();let word=bitcast<vec4u>(fog_words[h.offsets.w+${vectors + 1}u+index]);
 return FogVsmSamplingDescriptor(word.x,word.y,word.z,word.w);
}
fn fog_geometry_visibility(point:vec3f)->f32 {
 let h=fog_header();if h.domain.w==0.0{return 1.0;}
 let at=h.offsets.w;
 fog_vsm_constants.light_view=mat4x4f(fog_words[at],fog_words[at+1u],fog_words[at+2u],fog_words[at+3u]);
 for(var i=0u;i<16u;i++){fog_vsm_constants.clip_origin_extent[i]=fog_words[at+4u+i];}
 fog_vsm_constants.dimensions=bitcast<vec4u>(fog_words[at+20u]);
 fog_vsm_constants.control=bitcast<vec4u>(fog_words[at+21u]);
 fog_vsm_constants.filter_params=fog_words[at+22u];
 fog_vsm_constants.depth_range=fog_words[at+23u];
 fog_vsm_constants.identity=bitcast<vec4u>(fog_words[at+24u]);
 fog_vsm_constants.selector=fog_words[at+25u];
 fog_vsm_constants.footprint=fog_words[at+26u];
 let position=(point-vec3f(0.0,6360000.0,0.0))/h.domain.z;
 return fog_vsm_sample_directional(position,h.sun.xyz,FogShadowLight(h.sun.xyz),vec2f(0.0));
}
`;
}
