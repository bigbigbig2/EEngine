import { INCIDENT_BASE_PROJECTED_KERNEL_WGSL } from "./incident_hemisphere_transfer.js";
import { AUTHORED_INDEPENDENT_CLOSURE_WGSL,LIGHTING_BRDF_TYPES_WGSL,LIGHTING_GGX_WGSL,OPENPBR_CLOSURE_MATH_WGSL } from "../lighting_brdf.js";
import { INCIDENT_SOURCE_MATERIAL_WGSL } from "./incident_source_math.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "../ambient_occlusion_composition.js";
import { SPECULAR_AMBIENT_OCCLUSION_WGSL } from "../specular_ambient_occlusion.js";
import { WORLD_INCIDENT_FIELD_WGSL,worldProbeBindingsWgsl } from "./incident_directional_field.js";

export const WORLD_PROBE_TERMINAL_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${worldProbeBindingsWgsl(0,6,12)}
${ENVIRONMENT_BRDF_WGSL}${LIGHTING_BRDF_TYPES_WGSL}${OPENPBR_CLOSURE_MATH_WGSL}${LIGHTING_GGX_WGSL}
${AUTHORED_INDEPENDENT_CLOSURE_WGSL}${INCIDENT_SOURCE_MATERIAL_WGSL}${INCIDENT_BASE_PROJECTED_KERNEL_WGSL}
${NATIVE_DIFFUSE_AO_WGSL}${SPECULAR_AMBIENT_OCCLUSION_WGSL}
const PI:f32=3.141592653589793;const RECIPROCAL_PI:f32=0.31830988618379067154;const EPSILON:f32=1e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
fn terminal_nonnegative(x:vec3f)->bool{return all(x>=vec3f(0.0))&&all(x<=vec3f(3.402823466e38));}
@group(0) @binding(0) var<uniform> p:vec4u; // current actual world-use epoch and span capacity
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> materials:array<GiSecondaryMaterial>;
@group(0) @binding(5) var<storage,read_write> li:array<vec4f>;
@group(0) @binding(9) var dfg:texture_2d<f32>;
@group(0) @binding(10) var dfgSampler:sampler;

@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
  // A cleared Native material span cannot consume a prior stale hit.
  let i=id.x;if i>=p.y{return;}
  let h=hits[i];let r=rays[i];let m=materials[i];let direct=li[i];
  if h.identity.x!=1u||(direct.w!=1.0&&direct.w!=2.0)||m.energy.w==0.0{return;}
  // Directional terminal emission/unlit has no recursive reflected term.
  if m.energy.w==2.0{return;}
  // This pass only supports the ordinary continuous closure. Keep any
  // genuinely available direct result, but do not certify missing transport.
  if m.energy.w!=1.0||bitcast<u32>(m.glossy.w)!=0u{
    li[i]=vec4f(direct.rgb,2.0);return;
  }
  let d=r.directionFar.xyz;let wo=-d;let point=r.originNear.xyz+d*h.surface.x;
  let ng=select(-h.attributes.geometric.xyz,h.attributes.geometric.xyz,dot(h.attributes.geometric.xyz,wo)>0.0);
  let n=m.normal.xyz;
  let f=worldProbeSample(point,ng,false);
  if !world_field_available(f.field){li[i]=vec4f(direct.rgb,2.0);return;}
  var complete=direct.w==1.0&&world_field_known(f.field);
  // Only use a pre-integrated positive geometric irradiance for the same
  // normal. Genuinely mapped normals require the real directional integral;
  // never evaluate a truncated signed SH field then clamp away its errors.
  let sameNormal=all(abs(n-ng)<=vec3f(2.384185791015625e-7));
  var irradiance=vec3f(0.0);
  var glossy=vec3f(0.0);
  let wantsGloss=m.specular.w>0.0||any(m.specular.xyz>vec3f(0.0));
  let wantsDiffuse=any(m.diffuse.xyz>vec3f(0.0));
  let material=ep_material(m,0u);
  let g=SurfaceGeometry(n,ng,point,wo);
  if wantsDiffuse&&sameNormal {
    if f.irradiance.w==1.0&&terminal_nonnegative(f.irradiance.xyz){irradiance=f.irradiance.xyz;}
    else{complete=false;}
  }
  if (wantsDiffuse&&!sameNormal)||wantsGloss {
    var totalMass=0.0;
    for(var q=0u;q<4u;q++){
      let a=f.samples[q];let wi=a.directionState.xyz;let mass=a.weightedLi.w;
      if !(mass>=0.0&&mass<=1.0){complete=false;continue;}
      if mass==0.0{continue;}
      totalMass+=mass;
      if !(a.directionState.w==1.0||a.directionState.w==2.0)||
        !terminal_nonnegative(a.weightedLi.xyz)||!(dot(wi,wi)>0.99&&dot(wi,wi)<1.01){
        complete=false;continue;
      }
      if a.directionState.w!=1.0{complete=false;}
      // Probability mass belongs to this actual conditional draw, including
      // partial/unknown mass. Never renormalize only the resolved samples.
      let weighted=a.weightedLi.xyz*mass;
      if wantsDiffuse&&!sameNormal&&dot(ng,wi)>0.0{
        irradiance+=weighted*max(dot(n,wi),0.0);
      }
      if wantsGloss{
        let kernel=incident_base_projected_kernel(material,g,wi);
        if terminal_nonnegative(kernel){glossy+=weighted*kernel;}
        else{complete=false;}
      }
    }
    if !(abs(totalMass-1.0)<=0.0002){complete=false;}
  }
  let nv=max(dot(n,wo),0.0);
  let spec=environment_dfg_multi_scatter_f90(sample_environment_dfg(dfg,dfgSampler,nv,m.normal.w),m.specular.xyz,m.specular.w);
  let diff=irradiance*m.diffuse.xyz*RECIPROCAL_PI*
    environment_eon_diffuse_ratio(m.diffuse.xyz,nv,m.diffuse.w)*environment_ibl_diffuse_energy(spec)*
    native_diffuse_multi_bounce(material.occlusion,m.diffuse.xyz);
  glossy*=eengine_specular_ao_lagarde(nv,material.occlusion,m.normal.w);
  let result=direct.rgb+diff+glossy;
  if terminal_nonnegative(result){li[i]=vec4f(result,select(2.0,1.0,complete));}
  else{li[i]=vec4f(direct.rgb,2.0);}
}
`;
