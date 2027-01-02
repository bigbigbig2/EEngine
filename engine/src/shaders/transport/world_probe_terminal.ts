import { INCIDENT_HEMISPHERE_TRANSFER_WGSL,INCIDENT_BASE_PROJECTED_KERNEL_WGSL } from "./incident_hemisphere_transfer.js";
import { LIGHTING_BRDF_TYPES_WGSL,LIGHTING_GGX_WGSL,LIGHTING_PROJECTED_BRDF_WGSL,OPENPBR_CLOSURE_MATH_WGSL,AUTHORED_INDEPENDENT_CLOSURE_WGSL } from "../lighting_brdf.js";
import { INCIDENT_SOURCE_MATERIAL_WGSL } from "./incident_source_math.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";
import { GI_SECONDARY_EXTENDED_BRDF_WGSL } from "../gi/gi_secondary_extended.js";
import { GI_DIELECTRIC_TRANSPORT_WGSL } from "../gi/gi_dielectric_transport.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "../ambient_occlusion_composition.js";
import { SPECULAR_AMBIENT_OCCLUSION_WGSL } from "../specular_ambient_occlusion.js";
import { WORLD_INCIDENT_FIELD_WGSL,worldProbeBindingsWgsl } from "./incident_directional_field.js";
export function worldProbeTerminalWgsl(extended=false,dielectric=false,independent=false):string{
 if(dielectric&&!extended)throw new Error("Dielectric terminal needs actual Native tail");
 return /* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${worldProbeBindingsWgsl(0,6)}${ENVIRONMENT_BRDF_WGSL}${LIGHTING_BRDF_TYPES_WGSL}${extended?"":LIGHTING_GGX_WGSL+OPENPBR_CLOSURE_MATH_WGSL+AUTHORED_INDEPENDENT_CLOSURE_WGSL}${INCIDENT_SOURCE_MATERIAL_WGSL}${INCIDENT_HEMISPHERE_TRANSFER_WGSL}${NATIVE_DIFFUSE_AO_WGSL}${SPECULAR_AMBIENT_OCCLUSION_WGSL}
const PI:f32=3.141592653589793;const RECIPROCAL_PI:f32=0.31830988618379067154;const EPSILON:f32=1e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
${extended?LIGHTING_PROJECTED_BRDF_WGSL+GI_SECONDARY_EXTENDED_BRDF_WGSL:""}
${INCIDENT_BASE_PROJECTED_KERNEL_WGSL}
${dielectric?GI_DIELECTRIC_TRANSPORT_WGSL:""}
@group(0) @binding(0) var<uniform> p:vec4u; // current world epoch, span capacity, directed optical endpoint
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> materials:array<GiSecondaryMaterial>;

@group(0) @binding(5) var<storage,read_write> li:array<vec4f>;

@group(0) @binding(9) var dfg:texture_2d<f32>;
@group(0) @binding(10) var dfgSampler:sampler;
@group(0) @binding(11) var transfer:texture_2d_array<f32>;
// Conditional directions are genuine Li/proposal observations with original
// mass. Do not multiply the cosine again or renormalize only known directions.
${independent?`fn terminal_independent(f:ViewIncidentField,m:GiSecondaryMaterial,g:SurfaceGeometry,kind:u32)->vec3f{
 var rgb=vec3f(0.0);
 for(var j=0u;j<4u;j++){
  let a=f.samples[j];let l=a.directionState.xyz;
  if !(a.weightedLi.w>0.0)||dot(g.geometric_normal,l)<=0.0||!iht_unit(l)||!iht_finite(a.weightedLi.xyz){continue;}
  let e=authored_independent_directional(kind,m.diffuse.xyz,m.specular.xyz,m.normal.w,m.normal.xyz,m.glossy.xyz,g.view_direction,l);
  rgb+=a.weightedLi.xyz*(e.diffuse+e.specular)*a.weightedLi.w;
 }
 return rgb;
}`:""}
${extended?`
fn terminal_extended(f:ViewIncidentField,m:StandardMaterial,g:SurfaceGeometry)->vec3f{
 var rgb=vec3f(0.0);
 for(var j=0u;j<4u;j++){
  let a=f.samples[j];let l=a.directionState.xyz;
  if !(a.weightedLi.w>0.0)||!iht_unit(l)||!iht_finite(a.weightedLi.xyz){continue;}
  rgb+=a.weightedLi.xyz*gi_secondary_extended_weight(m,g,l)*a.weightedLi.w;
 }
 return rgb;
}`:""}
${dielectric?`
// Thin glTF shares one world field but queries actual oriented geometry on
// each side. Finite observations are a partial estimate, not evidence that a
// narrow high-frequency lobe is represented.
fn terminal_thin_side(f:ViewIncidentField,m:GiSecondaryMaterial,tail:GiSecondaryMaterial,g:SurfaceGeometry,front:bool,diffuseOnly:bool,entering:bool)->vec3f{
 var rgb=vec3f(0.0);
 for(var j=0u;j<4u;j++){
  let a=f.samples[j];let l=a.directionState.xyz;let go=dot(g.geometric_normal,l);
  if !(a.weightedLi.w>0.0)||((go>0.0)!=front)||go==0.0||!iht_unit(l)||!iht_finite(a.weightedLi.xyz){continue;}
  var value=vec3f(0.0);
  if diffuseOnly {
   let n=dielectric_align_normal(g.shading_normal,g.geometric_normal,g.view_direction);
   let ge=SurfaceGeometry(n,g.geometric_normal,g.position,g.view_direction);
   if front{value=dielectric_diffuse(m,ge,l)*(1.0-dielectric_coat_weight_geom(tail,g));}
  }else{
   let e=dielectric_eval(m,tail,g,l,1.0,tail.specular.w,entering,true);
   if e.valid{value=e.value;}
  }
  rgb+=a.weightedLi.xyz*value*a.weightedLi.w;
 }
 return rgb;
}`:""}
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 // The actual Native material span is fully cleared before its admitted
 // material production. Rounded unadmitted lanes have energy.w=0 and
 // cannot consume a prior stale hit. Reuse the freed binding for real use.
 let i=id.x;if i>=p.y{return;}let h=hits[i];let r=rays[i];let m=materials[i];
 if h.identity.x!=1u||(li[i].w!=1.0&&li[i].w!=2.0)||m.energy.w==0.0{return;}
 if m.energy.w==2.0{return;}
 if m.energy.w!=1.0{li[i].w=2.0;return;}
 let kind=bitcast<u32>(m.glossy.w);
 let d=r.directionFar.xyz;let wo=-d;let point=r.originNear.xyz+d*h.surface.x;
 let ng=select(-h.attributes.geometric.xyz,h.attributes.geometric.xyz,dot(h.attributes.geometric.xyz,-d)>0.0);
 ${extended||independent?`if kind!=0u{
  var indirect=vec3f(0.0);var diffuseWasEstimated=false;
  let g=SurfaceGeometry(m.normal.xyz,ng,point,wo);
  let front=worldProbeSample(point,ng);
  ${independent?`if (kind==1u||kind==2u)&&world_field_available(front.field){
   indirect=terminal_independent(front,m,g,kind);
  }`:"if false{}"}${extended?`else if kind==5u&&world_field_available(front.field)&&p.y+i<arrayLength(&materials){
   let tail=materials[p.y+i];var mat=ep_material(m,kind);
   if gi_secondary_extended_valid(tail){gi_secondary_apply_extended(&mat,tail);indirect=terminal_extended(front,mat,g);}
  }`:""}${dielectric?`else if kind==6u&&p.y+i<arrayLength(&materials){
   let tail=materials[p.y+i];
   if tail.normal.z==1.0&&tail.normal.y==0.0&&tail.specular.w>=1.0{
    // Directed optical continuation owns the specular/transmission residual.
    // Do not count the same optical lobe twice on a continuation path.
    let diffuseOnly=p.z!=0u;
    if world_field_available(front.field){indirect=terminal_thin_side(front,m,tail,g,true,diffuseOnly,h.surface.w!=0.0);diffuseWasEstimated=diffuseOnly;}
    if !diffuseOnly{
     let back=worldProbeSample(point,-ng);
     if world_field_available(back.field){indirect+=terminal_thin_side(back,m,tail,g,false,false,h.surface.w!=0.0);}
    }
   }
  }`:""}
  let value=li[i].rgb+indirect;
  if all(value>=vec3f(0.0))&&all(value<=vec3f(3.402823466e38)){li[i]=vec4f(value,select(2.0,3.0,diffuseWasEstimated));}
  else{li[i].w=2.0;}
  return;
 }`:"if kind!=0u{li[i].w=2.0;return;}"}
 let f=worldProbeSample(point,ng);if !world_field_available(f.field){li[i].w=2.0;return;}
 let n=m.normal.xyz;let nv=max(dot(n,wo),0.0);let spec=environment_dfg_multi_scatter_f90(sample_environment_dfg(dfg,dfgSampler,nv,m.normal.w),m.specular.xyz,m.specular.w);
 let material=ep_material(m,0u);let geometry=SurfaceGeometry(n,ng,point,wo);
 let reflected=incident_hemisphere_transfer(f.field,material,geometry,transfer,dfgSampler);
 // Same spherical control integral and actual directional remainder used by
 // primary receivers. No independent biased positive SH-only source solve.
 var irradiance=world_field_irradiance_signed(f.field,n);
 var glossy=select(vec3f(0.0),reflected.radiance,reflected.supported);
 for(var j=0u;j<4u;j++){
  let a=f.samples[j];let wi=a.directionState.xyz;let mass=a.weightedLi.w;
  if !(mass>0.0)||!iht_unit(wi)||!iht_finite(a.weightedLi.xyz){continue;}
  let kd=select(0.0,max(0.0,dot(n,wi)),dot(ng,wi)>0.0);
  let ks=incident_base_projected_kernel(material,geometry,wi);
  irradiance+=a.weightedLi.xyz*((kd-world_irradiance_kernel_projected(n,wi))*mass);
  if iht_finite(ks){glossy+=a.weightedLi.xyz*(ks-iht_kernel_projected(reflected,wi))*mass;}
 }
 let diff=max(irradiance,vec3f(0.0))*m.diffuse.xyz*RECIPROCAL_PI*environment_eon_diffuse_ratio(m.diffuse.xyz,nv,m.diffuse.w)*environment_ibl_diffuse_energy(spec)*native_diffuse_multi_bounce(material.occlusion,m.diffuse.xyz);
 glossy=max(glossy,vec3f(0.0))*eengine_specular_ao_lagarde(nv,material.occlusion,m.normal.w);
 let result=li[i].rgb+diff+glossy;if all(result>=vec3f(0.0))&&all(result<=vec3f(3.402823466e38)){li[i]=vec4f(result,select(2.0,1.0,li[i].w==1.0&&world_field_known(f.field)));}
}
`;

}
