import { DIRECTIONAL_LIGHT_DESCRIPTOR, POINT_LIGHT_DESCRIPTOR, RECT_AREA_LIGHT_DESCRIPTOR, SPOT_LIGHT_DESCRIPTOR, LIGHT_FLAG_AUTHORED_DIRECTIONAL, LIGHT_DATABASE_DEFINITION } from "../../gpu/LightDatabase.js";

import { AUTHORED_SKY_WORDS } from "../../material/InternalAuthoredDirectionalSky.js";
const directionalProfile=LIGHT_DATABASE_DEFINITION.get("light_rect_directional_profile")!;

// Both the material estimator and the exact geometry consumer reconstruct
// the very same original authored source sample from the published tuple.
export const PRIMARY_VISIBILITY_INCIDENT_WGSL = /* wgsl */ `
fn transport_directional_disc(axis:vec3f,cos_radius:f32,irradiance:vec3f,xi:vec2f)->GpuPrimitiveTypeTable {
  let c=mix(1.0,cos_radius,xi.x);
  let r=sqrt(max(0.0,1.0-c*c));
  let tangent=normalize(cross(select(vec3f(0.0,1.0,0.0),vec3f(1.0,0.0,0.0),abs(axis.y)>0.99),axis));
  let phi=6.283185307179586*xi.y;
  var incident:GpuPrimitiveTypeTable;
  incident.direction=normalize(axis*c+r*(tangent*cos(phi)+cross(axis,tangent)*sin(phi)));
  // Authored directional color is irradiance normal to the disk axis:
  // E=Le*pi*sin^2(theta), Le/pdf=2E/(1+cos(theta)).
  incident.color=irradiance*(2.0/(1.0+cos_radius));
  incident.radius=0.0;
  incident.distance=1e20;
  return incident;
}
fn primary_directional_sample(centre:GpuPrimitiveTypeTable,xi:vec2f)->GpuPrimitiveTypeTable{
  return transport_directional_disc(normalize(centre.direction),cos(clamp(centre.radius,0.0,1.5707963267948966)),centre.color,xi);
}
fn transport_invalid_light_sample()->GpuPrimitiveTypeTable{var inc:GpuPrimitiveTypeTable;inc.color=vec3f(-1.0);return inc;}
fn transport_sample_light(database:ptr<storage,array<u32>,read>,tuple:u32,world_pos:vec3f,xi:vec2f)->GpuPrimitiveTypeTable {
  let kind=tuple>>24u;
  let slot=tuple&0xffffffu;
  if(kind==0u){
    let src=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(database,slot);
    if src.radius==0.0&&all(src.position==world_pos){return transport_invalid_light_sample();}
    return sample_finite_point_incident(src,world_pos,xi);
  }
  if(kind==1u){
    let src=${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(database,slot);
    if src.radius==0.0&&all(src.position==world_pos){return transport_invalid_light_sample();}
    return sample_finite_spot_incident(src,world_pos,xi);
  }
  if(kind==2u){
    let src=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(database,slot);
    if (src.flags&${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u)!=0u {
      let lookup=${directionalProfile.page_lookup_address}u+slot/${directionalProfile.elements_per_page}u;
      if lookup>=arrayLength(database){return transport_invalid_light_sample();}
      let page=(*database)[lookup];if page==0xffffffffu{return transport_invalid_light_sample();}
      let base=page+${directionalProfile.page_header_words}u+slot%${directionalProfile.elements_per_page}u*${AUTHORED_SKY_WORDS}u;
      if base>arrayLength(database)||arrayLength(database)-base<${AUTHORED_SKY_WORDS}u{return transport_invalid_light_sample();}
    }
    return authored_rect_sample_incident(database,slot,src,world_pos,xi);
  }
  if(kind==3u){
    return primary_directional_sample(get_directional_light_info(${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(database,slot)),xi);
  }
  return transport_invalid_light_sample();
}
fn primary_visibility_incident(database:ptr<storage,array<u32>,read>,tuple:u32,world_pos:vec3f,pixel:vec2u,frame:u32)->GpuPrimitiveTypeTable {
  return transport_sample_light(database,tuple,world_pos,authored_light_sample_xi(pixel,frame,tuple));
}
`;

// Only private state: the caller writes a compact selected tuple / weighted
// contribution. Uniform/energy mixture has positive support even when the
// brightest sampled light is many orders of magnitude stronger.
export const PRIMARY_VISIBILITY_WGSL = /* wgsl */ `
${PRIMARY_VISIBILITY_INCIDENT_WGSL}
struct PrimaryVisibilityDemand {
  diffuse:vec3f,
  tuple:u32,
  specular:vec3f,
  valid:u32,
  probability:f32,
}
var<private> native_primary_visibility_demand:PrimaryVisibilityDemand;
var<private> primary_visibility_count:u32;
var<private> primary_visibility_uniform:bool;
var<private> primary_visibility_sum:f32;
var<private> primary_visibility_scale:f32;
var<private> primary_visibility_selected_weight:f32;
var<private> primary_visibility_invalid:bool;
fn primary_visibility_rng(pixel:vec2u,frame:u32,tuple:u32,salt:u32)->u32 {
  return authored_light_hash(authored_light_hash(pixel.x^salt)^authored_light_hash(pixel.y)^authored_light_hash(frame)^authored_light_hash(tuple^salt));
}
fn primary_visibility_begin(pixel:vec2u,frame:u32){
  native_primary_visibility_demand=PrimaryVisibilityDemand(vec3f(0.0),0xffffffffu,vec3f(0.0),0u,0.0);
  primary_visibility_count=0u;
  primary_visibility_uniform=(primary_visibility_rng(pixel,frame,0xffffffffu,0x91c74aa9u)&7u)==0u;
  primary_visibility_sum=0.0;
  primary_visibility_scale=0.0;
  primary_visibility_selected_weight=0.0;
  primary_visibility_invalid=false;
}
fn primary_visibility_consider(pixel:vec2u,frame:u32,tuple:u32,world_pos:vec3f,sample:GpuPrimitiveTypeTable,response:ReflectedLight) {
  let c=response.diffuse+response.specular;
  if(!all(vec3<bool>(finite_f32(c.x),finite_f32(c.y),finite_f32(c.z)))){
    primary_visibility_invalid=true;
    return;
  }
  let weight=max(max(c.x,c.y),c.z);
  if(weight<=0.0){return;}
  let d2=dot(sample.direction,sample.direction);
  if(!(sample.distance>0.0) || !finite_f32(sample.distance) || !(d2>0.99 && d2<1.01)
    || !all(vec3<bool>(finite_f32(world_pos.x),finite_f32(world_pos.y),finite_f32(world_pos.z)))){
    primary_visibility_invalid=true;
    return;
  }
  primary_visibility_count+=1u;
  // Normalize the running sum against the largest observed finite contribution
  // to avoid overflow even for high-dynamic-range authored emitters.
  let scale=max(weight,primary_visibility_scale);
  primary_visibility_sum=primary_visibility_sum*(primary_visibility_scale/scale)+weight/scale;
  primary_visibility_scale=scale;
  let h=primary_visibility_rng(pixel,frame,tuple,0x675da241u);
  var selected=false;
  if(primary_visibility_uniform){
    // Integer rejection makes a uniform draw without modulo bias.
    let n=primary_visibility_count;
    let threshold=(0u-n)%n;
    var h2=h;
    loop{
      if(h2>=threshold){break;}
      h2=authored_light_hash(h2^0x7e2915bdu);
    }
    selected=(h2%n)==0u;
  }else{
    let u=f32(h>>8u)*(1.0/16777216.0);
    selected=u<(weight/scale)/primary_visibility_sum;
  }
  if(selected){
    primary_visibility_selected_weight=weight;
    native_primary_visibility_demand.diffuse=response.diffuse;
    native_primary_visibility_demand.specular=response.specular;
    native_primary_visibility_demand.tuple=tuple;
    native_primary_visibility_demand.valid=1u;
  }
}
fn primary_visibility_finalize(){
  if(primary_visibility_invalid){
    native_primary_visibility_demand.valid=2u;
    native_primary_visibility_demand.tuple=0xfffffffeu;
    return;
  }
  if(primary_visibility_count==0u){return;}
  if(native_primary_visibility_demand.valid!=1u){
    native_primary_visibility_demand.valid=2u;
    native_primary_visibility_demand.tuple=0xfffffffeu;
    return;
  }
  let p=0.125/f32(primary_visibility_count)+0.875*(primary_visibility_selected_weight/primary_visibility_scale)/primary_visibility_sum;
  native_primary_visibility_demand.probability=p;
  native_primary_visibility_demand.diffuse/=p;
  native_primary_visibility_demand.specular/=p;
  let c=native_primary_visibility_demand.diffuse+native_primary_visibility_demand.specular;
  if(!all(vec3<bool>(finite_f32(c.x),finite_f32(c.y),finite_f32(c.z)))){
    native_primary_visibility_demand.valid=2u;
    native_primary_visibility_demand.tuple=0xfffffffeu;
  }
}
`;
