import { INCIDENT_HEMISPHERE_TRANSFER_WGSL } from "./incident_hemisphere_transfer.js";
import { LIGHTING_BRDF_TYPES_WGSL,OPENPBR_CLOSURE_MATH_WGSL } from "../lighting_brdf.js";
import { INCIDENT_SOURCE_MATERIAL_WGSL } from "./incident_source_math.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "../ambient_occlusion_composition.js";
import { SPECULAR_AMBIENT_OCCLUSION_WGSL } from "../specular_ambient_occlusion.js";
import { WORLD_INCIDENT_FIELD_WGSL,worldProbeBindingsWgsl } from "./incident_directional_field.js";
export const WORLD_PROBE_TERMINAL_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${worldProbeBindingsWgsl(0,6)}${ENVIRONMENT_BRDF_WGSL}${LIGHTING_BRDF_TYPES_WGSL}${OPENPBR_CLOSURE_MATH_WGSL}${INCIDENT_SOURCE_MATERIAL_WGSL}${INCIDENT_HEMISPHERE_TRANSFER_WGSL}${NATIVE_DIFFUSE_AO_WGSL}${SPECULAR_AMBIENT_OCCLUSION_WGSL}
const PI:f32=3.141592653589793;const RECIPROCAL_PI:f32=0.31830988618379067154;const EPSILON:f32=1e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
@group(0) @binding(0) var<uniform> p:vec4u; // current actual world-use epoch and span capacity
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> materials:array<GiSecondaryMaterial>;

@group(0) @binding(5) var<storage,read_write> li:array<vec4f>;

@group(0) @binding(9) var dfg:texture_2d<f32>;
@group(0) @binding(10) var dfgSampler:sampler;
@group(0) @binding(11) var transfer:texture_2d_array<f32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 // The actual Native material span is fully cleared before its admitted
 // material production. Rounded unadmitted lanes have energy.w=0 and
 // cannot consume a prior stale hit. Reuse the freed binding for real use.
 let i=id.x;if i>=p.y{return;}let h=hits[i];let r=rays[i];let m=materials[i];
 if h.identity.x!=1u||(li[i].w!=1.0&&li[i].w!=2.0)||m.energy.w==0.0{return;}
 if m.energy.w==2.0{return;}
 if m.energy.w!=1.0||bitcast<u32>(m.glossy.w)!=0u{li[i].w=2.0;return;}
 let d=r.directionFar.xyz;let wo=-d;let point=r.originNear.xyz+d*h.surface.x;
 let ng=select(-h.attributes.geometric.xyz,h.attributes.geometric.xyz,dot(h.attributes.geometric.xyz,-d)>0.0);
 let f=worldProbeMoments(point,ng);if !world_field_available(f){li[i].w=2.0;return;}
 let n=m.normal.xyz;let nv=max(dot(n,wo),0.0);let spec=environment_dfg_multi_scatter_f90(sample_environment_dfg(dfg,dfgSampler,nv,m.normal.w),m.specular.xyz,m.specular.w);
 let material=ep_material(m,0u);
 let diff=world_field_irradiance(f,n)*m.diffuse.xyz*RECIPROCAL_PI*environment_eon_diffuse_ratio(m.diffuse.xyz,nv,m.diffuse.w)*environment_ibl_diffuse_energy(spec)*native_diffuse_multi_bounce(material.occlusion,m.diffuse.xyz);
 let reflected=incident_hemisphere_transfer(f,material,SurfaceGeometry(n,ng,point,wo),transfer,dfgSampler);let glossy=max(reflected.radiance,vec3f(0.0))*eengine_specular_ao_lagarde(nv,material.occlusion,m.normal.w);
 let result=li[i].rgb+diff+glossy;if all(result>=vec3f(0.0))&&all(result<=vec3f(3.402823466e38)){li[i]=vec4f(result,select(2.0,1.0,li[i].w==1.0&&world_field_known(f)));}
}
`;
