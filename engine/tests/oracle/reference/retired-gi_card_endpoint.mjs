// RETIRED: after-Core8 endpoint candidate; historical mechanism oracle only.
// Never imported or compiled by production (actual natural coverage 0/4/0/0).
// Retired after-Core8 anonymous card response. Original source at 8dcea9601.
// Identical generated ES2022; only import locations changed.
import { GI_WORLD_CARD_RESIDUAL_WORDS } from "../../../.test-dist/shaders/gi/gi_world_card_radiance.js";
import { GI_SCENE_RAY_WGSL, giCompactFactArenaWgsl } from "../../../.test-dist/shaders/gi/gi_scene_query.js";
import { giCurrentLightingFieldWgsl } from "../../../.test-dist/shaders/gi/gi_current_lighting_field.js";
import { GI_CURRENT_LIGHTING_RESPONSE_WGSL } from "../../../.test-dist/shaders/gi/gi_current_lighting_response.js";
import { LIGHTING_BRDF_TYPES_WGSL, LIGHTING_BRDF_MATH_WGSL } from "../../../.test-dist/shaders/lighting_brdf.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../../.test-dist/shaders/atmosphere/runtime.js";
import { FOG_TYPES_AND_SAMPLING_WGSL } from "../../../.test-dist/shaders/atmosphere/height_fog.js";
import { GI_BROAD_MEDIUM_MATH_WGSL } from "../../../.test-dist/shaders/gi/gi_broad_medium.js";
import { GI_CURRENT_FIELD_OUTGOING_TAG, GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG, GI_F90_DEFERRED_TAG } from "../../../.test-dist/shaders/gi/gi_source_exact_tags.js";
/** One current material + D/I card product before the precise solver's
 * Native map/admission. Original closest geometry and physical medium are
 * still required. Textured sources transfer only within the actual physical
 * angular/receiver footprint, exact primitive and material identity. */
export function giCardEndpointWgsl(screen, physical) {
    return /*wgsl*/ `
${GI_SCENE_RAY_WGSL}
struct OriginalRay{origin:vec3f,owner:u32,direction:vec3f,last:f32}
struct OriginalHit{info:vec4u,surf:vec4u}
@group(0) @binding(0) var<storage,read> original:array<OriginalRay>;
@group(0) @binding(1) var<storage,read_write> hits:array<OriginalHit>;
@group(0) @binding(2) var<storage,read> counts:array<u32>;
@group(0) @binding(3) var<storage,read> facts:array<u32>;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read> fieldRows:array<u32>;
@group(0) @binding(6) var<storage,read> bounds:array<vec4f>;
@group(0) @binding(7) var<storage,read_write> receipt:array<atomic<u32>>;
@group(0) @binding(8) var<uniform> cfg:array<vec4u,2>;
${screen ? `
struct Probe {positionDepth:vec4f,normalValid:vec4f}
@group(0) @binding(9) var<storage,read> receiverDirections:array<u32>;
@group(0) @binding(10) var<storage,read> receiverProbes:array<Probe>;
` : `
@group(0) @binding(9) var<storage,read> receiverSlots:array<u32>;
`}
${giCompactFactArenaWgsl("facts")}
${giCurrentLightingFieldWgsl("fieldRows")}
const PI:f32=3.141592653589793;
const RECIPROCAL_PI:f32=1.0/PI;
const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${GI_CURRENT_LIGHTING_RESPONSE_WGSL}
${physical ? `
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${GI_BROAD_MEDIUM_MATH_WGSL}
@group(1) @binding(0) var<uniform> mediumEnv:PhysicalEnvironmentParameters;
@group(1) @binding(1) var mediumTrans:texture_2d<f32>;
@group(1) @binding(2) var mediumIrr:texture_2d<f32>;
@group(1) @binding(3) var mediumMulti:texture_2d<f32>;
@group(1) @binding(4) var mediumSampler:sampler;
@group(1) @binding(5) var<uniform> mediumFog:FogParameters;
` : ""}
fn outside_solids(p:vec3f,lease:u32)->bool{
 if arrayLength(&bounds)==0u{return false;}
 let h=bitcast<vec4u>(bounds[0]);if h.y!=1u||h.z!=lease||h.x>(arrayLength(&bounds)-1u)/2u{return false;}
 for(var i=0u;i<h.x;i++){if all(p>=bounds[1u+2u*i].xyz)&&all(p<=bounds[2u+2u*i].xyz){return false;}}
 return true;
}
${screen ? `
fn local_hemi(e:vec2f)->vec3f{
 let t=vec2f(e.x+e.y,e.x-e.y)*.5;return normalize(vec3f(t,max(0.0,1.0-abs(t.x)-abs(t.y))));
}
fn source_footprint(ray:OriginalRay,t:f32)->f32{
 let spp=cfg[1].w&255u;let oct=(cfg[1].w>>8u)&255u;
 if spp==0u||(oct!=4u&&oct!=8u)||ray.owner>=arrayLength(&receiverDirections)||ray.owner/spp>=arrayLength(&receiverProbes){return 0.0;}
 let word=receiverDirections[ray.owner];let cell=word&63u;
 if (word&64u)==0u||cell>=oct*oct{return 0.0;}
 let n=receiverProbes[ray.owner/spp].normalValid.xyz;if !gi_field_unit(n){return 0.0;}
 let s=select(-1.0,1.0,n.z>=0.0);let a=-1.0/(s+n.z);let b=n.x*n.y*a;
 let x=vec3f(1.0+s*n.x*n.x*a,s*b,-s*n.x);let y=vec3f(b,s+n.y*n.y*a,-n.y);
 let d=vec3f(dot(x,ray.direction),dot(y,ray.direction),dot(n,ray.direction));
 let span=2.0/f32(oct);let lo=vec2f(f32(cell%oct),f32(cell/oct))*span-vec2f(1);
 let center=local_hemi(lo+vec2f(span*.5));var radius=1.0;
 let C=array<vec2f,4>(lo,lo+vec2f(span,0),lo+vec2f(span),lo+vec2f(0,span));
 for(var k=0u;k<4u;k++){
   let p=C[k];let q=C[(k+1u)&3u];let m=(p+q)*.5;
   let v0=local_hemi(p);let v1=local_hemi(m);let v2=local_hemi(q);
   let e=array<vec3f,2>(cross(v0,v1),cross(v1,v2));
   for(var seg=0u;seg<2u;seg++){
     let edge=e[seg];if dot(edge,edge)<1e-12{return 0.0;}
     let plane=normalize(edge)*select(-1.0,1.0,dot(edge,center)>0.0);
     radius=min(radius,dot(plane,d));
   }
 }
 if !(radius>0.0&&radius<1.0){return 0.0;}
 return t*radius/sqrt(max(1.0-radius*radius,1e-6));
}
` : `
fn source_footprint(ray:OriginalRay,t:f32)->f32{
 let i=(ray.owner>>8u)&8191u;if i>=arrayLength(&receiverSlots){return 0.0;}
 let slot=receiverSlots[i];let b=gi_clf_base(slot);if b==0u||(fieldRows[b+1u]&GI_CLF_SOURCE_EON)==0u{return 0.0;}
 let radius=bitcast<f32>(fieldRows[b+45u]);let n=gi_clf_oct(fieldRows[slot*4u+3u]);
 return select(0.0,radius*abs(dot(n,ray.direction)),radius>0.0&&radius<=4.0&&gi_field_unit(n));
}
`}
fn card_response(p:vec3f,n:vec3f,smoothNormal:vec3f,wo:vec3f,fact:GiSceneHitFact,footprint:f32,lease:u32)->vec4f{
 let internal=${!screen};
 var I=gi_current_coarse_field_mode(p,n,fact.identity,fact.geometry,lease,internal,true,footprint);
 if !I.atlasDirectValid||I.slot>=GI_ATLAS_SLOTS||I.singularPending{return vec4f(0);}
 if !internal&&(!I.indirectValid||I.propagation<2u){return vec4f(0);}
 if internal&&!I.indirectValid{I.valid=true;I.indirectMediumQualified=true;I.mediumQualified=true;}
 if !I.valid{return vec4f(0);}
 let slot=I.slot;let b=gi_clf_base(slot);let src=GI_CLF_CAPACITY*9u+slot*7u;
 if (fieldRows[b+1u]&GI_CLF_SOURCE_EON)==0u||fieldRows[b+47u]!=1u||fieldRows[src+2u]!=fact.identity.z{return vec4f(0);}
 let constantMaterial=fieldRows[b+46u]==bitcast<u32>(1.0);
 let capture=bitcast<f32>(fieldRows[b+45u]);
 if !constantMaterial{
   if any(vec2u(fieldRows[src+5u],fieldRows[src+6u])!=fact.geometry.zw)||!(capture>0.0&&capture<=4.0)||
      distance(p,gi_clf_rgb(slot*4u))+capture>footprint{return vec4f(0);}
 }
 let mapped=select(gi_clf_rgb(b+40u),smoothNormal,constantMaterial);
 var m:StandardMaterial;m.diffuse=gi_clf_rgb(b+32u);m.diffuseRoughness=bitcast<f32>(fieldRows[b+35u]);
 m.specularF0=gi_clf_rgb(b+36u);m.specularF90=bitcast<f32>(fieldRows[b+39u]);
 m.roughness=bitcast<f32>(fieldRows[b+43u]);m.occlusion=bitcast<f32>(fieldRows[b+44u]);
 m.energyCompensation=vec3f(1);m.independentGlossyNormal=mapped;m.f82Tint=vec3f(1);
 ${physical ? `if (cfg[0].w&128u)!=0u&&mediumEnv.ground_sun_transmittance.w<=.5&&mediumEnv.moon_intensity>0.0&&any(atmosphere_moon_direct_irradiance(p,mediumEnv,mediumTrans,mediumSampler)>vec3f(0)){return vec4f(0);}` : ""}
 let q=gi_current_lighting_response(m,SurfaceGeometry(mapped,n,p,wo),I,(cfg[0].w&64u)!=0u,(cfg[0].w&128u)!=0u,${physical ? "select(.004675,0.0,mediumEnv.ground_sun_transmittance.w>.5)" : "0.0"});
 return select(vec4f(0),vec4f(q.rgb,f32(min(8u,1u+I.propagation))),q.valid);
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) tid:vec3u){
 let k=cfg[1].x+tid.x;if tid.x>=cfg[1].y{return;}
 var i=k;
 if (cfg[0].w&256u)!=0u{
   let at=4u+${GI_WORLD_CARD_RESIDUAL_WORDS}u*k;
   if k>=counts[3]||at+4u>=arrayLength(&counts){return;}i=counts[at];
 }else if i>=counts[0]{return;}
 if i>=cfg[0].x||i>=arrayLength(&original)||i>=arrayLength(&hits)||i>=arrayLength(&rays){return;}
 let r=original[i];let ch=hits[i];
 if ${screen ? "false" : "(r.owner&3u)!=0u"}||((ch.surf.w!=${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u)&&(ch.surf.w!=${GI_F90_DEFERRED_TAG}u)){return;}
 let f=gi_compact_fact_load(i,gi_compact_hit_capacity());let ray=rays[i];
 let rawN=gi_compact_geometric_raw_words(i,gi_compact_hit_capacity());
 let n=bitcast<vec3f>(rawN.xyz);let smoothNormal=gi_clf_oct(rawN.w);let t=f.surface.x;
 if f.identity.x!=1u||(f.work.y&0x80000000u)==0u||f.identity.z!=ch.info.y||f.identity.y!=ch.surf.x||f.geometry.z!=ch.info.w||bitcast<u32>(t)!=ch.info.z||
    !gi_field_unit(n)||!gi_clf_coarse_surface_eligible(f.identity)||dot(n,-r.direction)<=0.0||
    !all(ray.originNear.xyz==r.origin)||!all(ray.directionFar.xyz==r.direction)||!(t>=ray.originNear.w&&t<=ray.directionFar.w){return;}
 let lease=gi_current_lighting_field_lease();if lease==0u||!outside_solids(r.origin,lease){return;}
 let p=r.origin+r.direction*t;
 let value=card_response(p,n,smoothNormal,-r.direction,f,source_footprint(r,t),lease);
 if !(value.w>0.0){return;}
 var rgb=value.xyz;
 ${physical ? `let medium=gi_broad_medium_segment(r.origin,p,mediumFog,mediumEnv,mediumTrans,mediumIrr,mediumMulti,mediumSampler);
 if !medium.valid{return;}rgb=medium.inscattering+medium.transmittance*rgb;` : ""}
 if !gi_field_rgb_valid(rgb)||${screen ? "any(rgb>=vec3f(65000))" : "false"}{return;}
 hits[i].info=vec4u(1u|(f.identity.z<<2u),0u,ch.info.z,u32(value.w));
 hits[i].surf=vec4u(bitcast<vec3u>(rgb),${GI_CURRENT_FIELD_OUTGOING_TAG}u);
 let base=select(0u,36u,(cfg[0].w&4u)!=0u&&cfg[0].z!=0u);
 if (cfg[0].w&15u)!=0u{atomicAdd(&receipt[base],1u);atomicAdd(&receipt[base+4u],1u);}
 if (cfg[0].w&32u)!=0u{atomicAdd(&receipt[base+21u],1u);atomicAdd(&receipt[base+33u],1u);atomicAdd(&receipt[base+34u],1u);}
 atomicAdd(&receipt[73u],1u);
}
`;
}
