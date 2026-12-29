// Historical sampled-material EON source path; never imported by production.
import { atmosphereRuntimeWgsl } from "../../../.test-dist/shaders/atmosphere/runtime.js";
import { LIGHTING_BRDF_TYPES_WGSL, LIGHTING_BRDF_MATH_WGSL } from "../../../.test-dist/shaders/lighting_brdf.js";
import { GI_SCENE_RAY_WGSL, giCompactFactArenaWgsl } from "../../../.test-dist/shaders/gi/gi_scene_query.js";
import { giCurrentLightingFieldWgsl } from "../../../.test-dist/shaders/gi/gi_current_lighting_field.js";
import { GI_CURRENT_LIGHTING_RESPONSE_WGSL } from "../../../.test-dist/shaders/gi/gi_current_lighting_response.js";
import { GI_CURRENT_EON_ENDPOINT_TAG, GI_CURRENT_FIELD_ENDPOINT_TAG, GI_CURRENT_FIELD_OUTGOING_TAG, GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG } from "../../../.test-dist/shaders/gi/gi_source_exact_tags.js";
/** The ordinary EON base closure is sampled by the real Native source birth.
 * Its six private source-row words replace unused outgoing/direct-Lo words.
 * Exact raw geometry, same source identity, original optical footprint and
 * current incident moments are mandatory. This is broad world/screen GI, not
 * a replacement for a narrow specular or true extended Native hit. */
export function giSourceEonFieldResponseWgsl(physical) {
    return /*wgsl*/ `
const PI:f32=3.14159265358979323846;const RECIPROCAL_PI:f32=1.0/PI;const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable{direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${GI_CURRENT_LIGHTING_RESPONSE_WGSL}
${physical ? atmosphereRuntimeWgsl() + `@group(1) @binding(0) var<uniform> atmosphere:PhysicalEnvironmentParameters;
@group(1) @binding(1) var transmittance:texture_2d<f32>;
@group(1) @binding(2) var atmosphere_sampler:sampler;` : ""}
// Internal world iteration may use a genuinely current direct-only product,
// never expose it as complete external outgoing. The directional moment of
// the actual selected local source is known; no old indirect RGB is read.
fn gi_eon_direct_seed(slot:u32,h:u32)->GiCurrentLightingField{
 var out:GiCurrentLightingField;let b=gi_clf_base(slot);let flags=field[b+1u];let frame=field[h+3u];
 let stamp=field[b+28u];let vacuum=(field[h+15u]&1u)!=0u;
 if gi_clf_source_rank(slot,h)==0u||(flags&GI_CLF_DIRECT_READY)==0u||(!vacuum&&(flags&GI_CLF_DIRECT_MEDIUM)==0u)||
    stamp==0u||stamp>frame+1u||((flags&GI_CLF_BRICK_DIRECT)==0u&&frame+1u-stamp>select(32u,16u,(field[h+15u]&2u)!=0u)){return out;}
 out.irradianceNormal=gi_clf_oct(field[slot*4u+3u]);out.localIrradiance=gi_clf_rgb(b+2u);
 out.nonSolarIrradiance=out.localIrradiance;out.sunDirection=gi_clf_rgb(h+7u);out.sunIrradiance=gi_clf_rgb(h+10u);
 out.sunSourceActive=any(out.sunIrradiance>vec3f(0.0));out.sunTanRadius=unpack2x16float(field[h+15u]).y;
 out.sunProjected=(flags&GI_CLF_PROJECTED_SOLAR)!=0u;out.visibleIncident=(flags&GI_CLF_RASTER_SOLAR)!=0u;
 out.sunVisibility=bitcast<f32>(field[b+8u]);
 if (flags&(GI_CLF_RASTER_SOLAR|GI_CLF_PROJECTED_SOLAR))!=0u{out.sunVisibility=1.0;out.sunIrradiance=gi_clf_unpack_solar_rgb9e5(field[b+8u]);}
 else if (flags&GI_CLF_DIRECT_MEDIUM)!=0u{let t=field[b+27u]>>16u;out.sunIrradiance*=vec3f(f32(t&31u)/31.0,f32((t>>5u)&63u)/63.0,f32((t>>11u)&31u)/31.0);}
 let d=gi_clf_oct(field[b+24u])*(f32((field[b+27u]>>3u)&31u)/31.0);
 out.localDirectionMean=d;out.directionMomentX=vec3f(d.x);out.directionMomentY=vec3f(d.y);out.directionMomentZ=vec3f(d.z);
 out.momentCount=1u;out.varianceRatio=0.0;out.indirectMediumQualified=true;out.slot=slot;
 // Independent singular ownership is not a direct-only approximation.
 let C=gi_clf_singular(slot,h);out.singularIrradiance=C.irradiance;out.singularDirection=C.direction;out.singularNormal=out.irradianceNormal;out.singularValid=C.ready;out.singularPending=C.pending;
 out.valid=gi_clf_finite_rgb(out.localIrradiance)&&gi_clf_finite_rgb(out.sunIrradiance)&&out.sunVisibility>=0.0&&out.sunVisibility<=1.0;
 return out;
}
fn gi_eon_cached_response(p:vec3f,n:vec3f,wo:vec3f,id:vec4u,geometry:vec4u,lease:u32,footprint:f32,internal:bool)->vec4f{
 let h=gi_clf_header();if h==0u||lease!=field[h+2u]||id.x!=1u||!(footprint>=0.0&&footprint<=.5)||!gi_field_unit(n)||!gi_field_unit(wo)||dot(n,wo)<=.15{return vec4f(0);}
 var f=gi_current_lighting_field(p,n,id,geometry,lease);
 var depth=0u;
 if f.valid{depth=min(8u,1u+((field[gi_clf_base(f.slot)+27u]>>8u)&255u));}
 else{
   // Same retained source row may not yet have mature incident lighting.
   // Internal direct seeds advance only the actual world cell iteration.
   var slot=0xffffffffu;let first=select(0u,1u,footprint>.125);let coldRadius=select(footprint,.5,footprint==0.0);
   for(var j=0u;j<2u;j++){let l=first^j;let q=gi_clf_known_oriented_slot(p,n,l,h,id,geometry,6u);
     if q<GI_CLF_CAPACITY&&gi_clf_structural_row(q,p,n,wo,coldRadius,h,l){slot=q;break;}}
   if slot>=GI_CLF_CAPACITY{return vec4f(0);}
   if (field[gi_clf_base(slot)+1u]&GI_CLF_SOURCE_EON)==0u{return vec4f(0,0,0,-1);}
   if !internal{return vec4f(0);}
   f=gi_eon_direct_seed(slot,h);if !f.valid{return vec4f(0);}
   if (field[h+15u]&8u)!=0u&&!f.singularValid&&!f.singularPending{
     for(var l=0u;l<2u;l++){let q=gi_clf_known_oriented_slot(p,n,l,h,id,geometry,5u);if q<GI_CLF_CAPACITY{let C=gi_clf_singular(q,h);if C.ready||C.pending{return vec4f(0);}}}
   }
   depth=1u;
 }
 let slot=f.slot;let b=gi_clf_base(slot);let flags=field[b+1u];
 if (flags&GI_CLF_SOURCE_EON)==0u{return vec4f(0,0,0,-1);}
 let src=GI_CLF_CAPACITY*9u+slot*7u;let donor=gi_clf_rgb(slot*4u);let lod=(field[(GI_CLF_CAPACITY+slot)*4u+3u]>>3u)&7u;
 let support=.125*exp2(f32(min(lod,4u)));
 let sameAddress=all(geometry.zw!=vec2u(0xffffffffu))&&all(vec2u(field[src+5u],field[src+6u])==geometry.zw);
 let samePrimitive=sameAddress&&distance(donor,p)<=.035;
 // Zero is the already existing diffuse screen-probe broad source support,
 // never the finite world/sharp ray footprint.
 let broad=(flags&GI_CLF_BRICK_EDGE)!=0u&&(footprint==0.0||footprint>=support);
 if !(samePrimitive||broad){return vec4f(0,0,0,-1);}
 ${physical ? `if atmosphere.ground_sun_transmittance.w<=.5&&atmosphere.moon_intensity>0.0&&any(atmosphere_moon_direct_irradiance(p,atmosphere,transmittance,atmosphere_sampler)>vec3f(0)){return vec4f(0,0,0,-1);}` : ""}
 let raw=unpack4x8unorm(field[b+29u]);let eonAo=field[b+30u];let mapped=gi_clf_oct(field[b+31u]);
 var m:StandardMaterial;m.diffuse=gi_clf_rgb(b+17u);m.diffuseRoughness=f32(eonAo&255u)/255.0;
 m.roughness=select(max(.002,raw.a*raw.a),.88,field[b+29u]==0u);m.specularF0=raw.rgb*raw.rgb;
 m.specularF90=select(1.0,0.0,field[b+29u]==0u);m.occlusion=f32((eonAo>>8u)&255u)/255.0;
 m.energyCompensation=vec3f(1);m.f82Tint=vec3f(1);m.independentGlossyNormal=mapped;
 let q=gi_current_lighting_response(m,SurfaceGeometry(mapped,n,p,wo),f,true,true,${physical ? "select(.004675,0.0,atmosphere.ground_sun_transmittance.w>.5)" : "0.0"});
 return vec4f(q.rgb,select(-1.0,f32(depth),q.valid));
}
`;
}
/** Same actual canonical ray/fact already produced by the geometry owner.
 * A physical EON field is sampled once. Its local outgoing is not yet the
 * actual finite medium segment; the existing segment owner still pays that. */
export function giSourceEonEndpointResolveWgsl(screen, screenMedium, physical) {
    return /*wgsl*/ `
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(1) var<storage,read> counts:array<u32>;
struct SourceHit{info:vec4u,surf:vec4u}
@group(0) @binding(2) var<storage,read_write> hits:array<SourceHit>;
@group(0) @binding(3) var<storage,read> facts:array<u32>;
${giCompactFactArenaWgsl("facts")}
@group(0) @binding(4) var<storage,read> field:array<u32>;
${giCurrentLightingFieldWgsl("field")}
${giSourceEonFieldResponseWgsl(physical)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=counts[0]||i>=arrayLength(&rays)||i>=arrayLength(&hits)||(hits[i].surf.w!=${GI_CURRENT_EON_ENDPOINT_TAG}u){return;}
 let ch=hits[i];let fact=gi_compact_fact_load(i,gi_compact_hit_capacity());let t=bitcast<f32>(ch.info.z);
 let slot=ch.info.x>>2u;
 if (fact.work.y&0x80000000u)==0u||fact.identity.x!=1u||fact.identity.z!=slot||fact.geometry.z!=ch.info.w||fact.surface.x!=t{
  hits[i].info.x=0u;hits[i].surf=vec4u(0);return;
 }
 let ray=rays[i];let p=ray.originNear.xyz+ray.directionFar.xyz*t;let n=gi_clf_oct(ch.info.y);let wo=-ray.directionFar.xyz;
 let q=gi_eon_cached_response(p,n,wo,fact.identity,fact.geometry,gi_current_lighting_field_lease(),${screen ? "0.0" : "clamp(.12+.02*t,.12,.45)"},${!screen});
 if q.w>0.0&&all(q.xyz>=vec3f(0))&&all(q.xyz<vec3f(65000.0)){
   hits[i].surf=vec4u(bitcast<vec3u>(q.xyz),${screen && !screenMedium ? GI_CURRENT_FIELD_OUTGOING_TAG : GI_CURRENT_FIELD_ENDPOINT_TAG}u);
   ${screen ? "" : "hits[i].info.w=u32(q.w);"}return;
 }
 // No cold future-only debt can replace the real exact same-frame source.
 // Its one existing actual source nomination is still allowed.
 hits[i].info=vec4u(0u,slot,ch.info.z,ch.info.w);
 hits[i].surf=vec4u(fact.identity.y,0,0,${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u);
}
`;
}
