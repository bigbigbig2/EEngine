import {GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl} from "./gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl} from "./gi_scene_material.js";
import {giForwardPathWgsl} from "./gi_forward_incident.js";
import {GI_SECONDARY_NUMERIC_WGSL,GI_SECONDARY_BRDF_WGSL} from "./gi_forward_secondary.js";
import {GI_SURFACE_CACHE_LOOKUP_WGSL} from "./gi_surface_cache.js";
import {NATIVE_SURFACE_OCCLUSION_WGSL} from "../surface_occlusion.js";
import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";

/** Exactly one common outgoing incident chart, populated only by actual
 * complete cosine-domain world solves with the current physical medium.
 * Applying it at a displaced receiver is explicitly provisional: the actual
 * receiver's EON/normal/texture/continuous BRDF and current direct visibility
 * are still evaluated. Independent fixed fresh repairs preserve dynamic
 * response and complex/delta events never enter this reconstruction. */
export function giForwardPhysicalChartWgsl(dielectric:boolean,medium:boolean):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(dielectric,medium,false)}
${GI_SECONDARY_NUMERIC_WGSL}
${GI_SECONDARY_BRDF_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
@group(0) @binding(0) var<uniform> actual:vec4u;
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read> hits:array<u32>;
${giCompactFactArenaWgsl("hits")}
@group(0) @binding(4) var<storage,read> exactMaterials:array<u32>;
${giCompactMaterialArenaWgsl("exactMaterials",false)}
@group(0) @binding(5) var<storage,read> paths:array<vec4u>;
@group(0) @binding(6) var<storage,read> lanes:array<vec2u>;
@group(0) @binding(7) var<storage,read_write> chartContribution:array<vec4f>;
const CHART_LUMA:vec3f=vec3f(.2126,.7152,.0722);
struct ChartDonor{slot:u32,normal:vec3f,age:u32,spatial:f32,valid:bool}
fn chart_donor(slot:u32,p:vec3f,n:vec3f,h:GiSceneHit,size:f32,publication:vec4u)->ChartDonor{
 var out:ChartDonor;
 if slot>=GI_SURFACE_CACHE_CAPACITY{return out;}
 let life=atomicLoad(&gi_surface_cache_life[slot]);
 if ((life>>16u)&3u)!=GI_SURFACE_CACHE_STATE_READY||(life&(GI_SURFACE_CACHE_DIRTY_DEBT_BIT|GI_SURFACE_CACHE_STALE_DIRECT))!=0u||!gi_surface_cache_key_is_live(atomicLoad(&gi_surface_cache_keys[slot])){return out;}
 let b=gi_surface_cache_source_base(slot);
 // Actual same current surface chart, independent of the receiving texture
 // values. Do not require identical source triangle: adjacent coplanar
 // triangles within the local cell share the incident field, not their BRDF.
 if b+6u>=arrayLength(&gi_surface_cache_geometry)||wave.z==0u||gi_surface_cache_geometry[b]!=wave.z||
    gi_surface_cache_geometry[b+1u]!=h.identity.y||gi_surface_cache_geometry[b+2u]!=h.identity.z||
    gi_surface_cache_geometry[b+3u]!=h.geometry.x||gi_surface_cache_geometry[b+4u]!=h.geometry.y||gi_surface_cache_geometry[b+6u]!=h.geometry.w{return out;}
 let g=gi_surface_cache_read_geometry(slot);let d=g.position-p;let span=min(size*0.9,.5);
 if !fgi_finite_normal(g.normal)||dot(g.normal,n)<.98||abs(dot(d,n))>max(.001,size*.02)||dot(d,d)>span*span{return out;}
 // The true matched receiver declares actual demand even while its real
 // independent observations are immature. The original current path then
 // repairs it; the ordinary world scheduler services the same chart cell.
 gi_sc_mark_actual_slot(slot,GI_SC_CHART_DEMAND|GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
 let header=gi_surface_cache_physical_chart_header(slot,publication.x);
 if header.y!=8u||header.w!=0u||header.z>publication.y||publication.y-header.z>64u{return out;}
 return ChartDonor(slot,g.normal,publication.y-header.z,max(length(d)/max(span,1e-5),clamp((1.0-dot(g.normal,n))/.02,0.0,1.0)),true);
}
fn chart_lookup(p:vec3f,n:vec3f,h:GiSceneHit,publication:vec4u)->ChartDonor{
 var best:ChartDonor;
 let distance=length(p-gi_surface_cache_world.referenceCamera.xyz);
 let lod=u32(clamp(floor(log2(max(distance,GI_SURFACE_CACHE_D0)/GI_SURFACE_CACHE_D0)),0.0,4.0));
 let size=GI_SURFACE_CACHE_S0*exp2(f32(lod));let axis=gi_surface_cache_axis(n);let na=axis>>1u;
 let centered=gi_surface_cache_lookup_existing(p,n);
 if centered.found{let c=chart_donor(centered.slot,p,n,h,size,publication);if c.valid{return c;}}
 let shifted=gi_surface_cache_lookup_existing(p+n*.001,n);
 if shifted.found&&(!centered.found||shifted.slot!=centered.slot){let c=chart_donor(shifted.slot,p,n,h,size,publication);if c.valid{return c;}}
 let coord=p/size;let base=vec3i(floor(coord));let ua=select(0u,1u,na==0u);let va=select(2u,1u,na==2u);
 let uv=vec2i(floor(vec2f(coord[ua],coord[va])-vec2f(.5)));
 for(var k=0u;k<4u;k++){
   var cell=base;cell[ua]=uv.x+i32(k&1u);cell[va]=uv.y+i32(k>>1u);
   let slot=gi_surface_cache_find_ready_readonly_cell(cell,axis,lod);if slot<0{continue;}
   let c=chart_donor(u32(slot),p,n,h,size,publication);if c.valid&&(!best.valid||c.spatial<best.spatial){best=c;}
 }
 if !best.valid{
   // A secondary-visible surface is real demand even when the main-view GI
   // never saw it (e.g. a diffuse wall behind glass). Use the existing world
   // cell key/claim/birth scheduler, not a second world owner. The same
   // frame remains an ordinary full solve; only later true source birth
   // and independent incoming observations can qualify a chart.
   var demand=centered;
   if !demand.found{demand=gi_surface_cache_lookup_or_create(p,n,false);}
   if demand.found{
     let state=(atomicLoad(&gi_surface_cache_life[demand.slot])>>16u)&3u;
     if demand.created||state==GI_SURFACE_CACHE_STATE_NEW||state==GI_SURFACE_CACHE_STATE_PENDING{
       gi_sc_mark_actual_slot(demand.slot,GI_SC_CHART_DEMAND|GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
     }
   }
 }
 return best;
}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let job=id.x;if job>=actual.w||job>=wave.y||job>=arrayLength(&lanes){return;}
 let e=lanes[job];let i=e.x;let index=e.y;if i>=arrayLength(&chartContribution){return;}chartContribution[i]=vec4f(0.0);
 if i>=wave.y||index>=wave.y||index>=fgi_path_capacity()||i>=arrayLength(&rays)||i>=gi_compact_hit_capacity()||i>=gi_compact_material_capacity(){return;}
 let state=fgi_state(index).x;if state!=0u&&state!=1u{return;}
 ${dielectric?`let header=fgi_medium_header(index);if header.x!=0u||header.z!=1u||!(bitcast<f32>(header.w)>0.0){return;}`:""}
 ${medium?`let tag=fgi_sky_source(index).z;if tag!=1.0&&tag!=2.0{return;}`:""}
 let publication=gi_surface_cache_physical_chart_publication();if publication.x==0u||publication.z!=1u||wave.z!=bitcast<u32>(gi_surface_cache_world.sunIrradiance.w){return;}
 let ray=rays[i];let h=gi_compact_hit_load(i,gi_compact_hit_capacity(),ray);let s=gi_compact_material_load(i);let kind=bitcast<u32>(s.glossy.w);
 if !sec_supported(h,s,ray,false,false)||kind>2u||(h.identity.w&${GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.Unlit}u)!=0u||any(s.emission.rgb>vec3f(0.0))||!any(s.diffuse.rgb>vec3f(0.0)){return;}
 let n=h.attributes.geometric.xyz;let wo=-ray.directionFar.xyz;if dot(n,s.normal.xyz)<.90||dot(s.normal.xyz,wo)<.15{return;}
 let p=ray.originNear.xyz+ray.directionFar.xyz*h.surface.x;
 // Fixed independent fresh schedule for every receiver, not a test of the
 // production radiance's amplitude. Even a mature field cannot suppress
 // current positive sampling: one in four phases is always a full solve.
 let repair=fgi_hash(h.identity.y^fgi_hash(h.geometry.z)^fgi_hash(bitcast<u32>(p.x))^fgi_hash(bitcast<u32>(p.y))^fgi_hash(bitcast<u32>(p.z)))+wave.x;
 if (repair&3u)==0u{return;}
 let donor=chart_lookup(p,n,h,publication);if !donor.valid{return;}
 let gloss=any(s.specular>vec4f(0.0));
 let noV=saturate(dot(s.normal.xyz,wo));let alpha=max(s.normal.w*s.normal.w,1e-4);
 let rough=clamp(s.normal.w,.002,1.0);let r2=rough*rough;
 let msE=clamp(1.0-r2*(.39976+.24150*noV+.09411*rough+1.26988*noV*rough-.82848*noV*noV-.46991*r2),.28,1.0);
 let msComp=vec3f(1.0)+s.specular.rgb*(1.0/msE-1.0);
 // Base exact view-only diffuse interface factor is invariant across chart
 // directions. Thin-film/coat/anisotropy are absent by actual kind<=2 state.
 let diffuseTrans=select(vec3f(1.0),openpbr_dielectric_diffuse_trans(s.specular.rgb,vec3f(0.0),noV,s.normal.w,false,false,s.specular.w),kind==0u&&gloss);
 // Broad weak continuous glossy response is integrated against the *same*
 // physical observations. Sharp mirror, strong metal and other closures
 // retain the existing full direction path. This is the actual lobe removal
 // that makes a supported ordinary diffuse surface a terminal event.
 let broadGloss=gloss&&s.normal.w>=.48&&dot(s.glossy.xyz,n)>=.90&&
   dot(s.specular.rgb,CHART_LUMA)<=.33*max(dot(s.diffuse.rgb,CHART_LUMA),.0001);
 var qual=vec3f(0.0);var q2=vec3f(0.0);var prod=vec3f(0.0);
 for(var k=0u;k<8u;k++){
   let sample=gi_surface_cache_physical_chart_sample(donor.slot,k);
   let c=dot(donor.normal,sample.direction);
   if !(c>1e-5)||!fgi_finite_normal(sample.direction)||!fgi_rgb_valid(sample.radiance){return;}
   var v=vec3f(0.0);
   if dot(n,sample.direction)>0.0{
     // Same exact ordinary closure math as sec_weight. Factor view-only
     // base response once; never instantiate all extended/finite-light
     // branches for each direction. Proposal is actual donor cos(L)/pi.
     let l=sample.direction;let noL=saturate(dot(s.normal.xyz,l));var projected=vec3f(0.0);
     if kind==0u&&noL>0.0{
       projected=openpbr_eon_diffuse_brdf_pi(s.diffuse.rgb,s.diffuse.w,noL,noV,dot(l,wo))*diffuseTrans*noL;
       if broadGloss{
         let h=normalize(l+wo);let noH=saturate(dot(s.normal.xyz,h));let voH=saturate(dot(wo,h));
         let f=F_OpenPBR_Direct(s.specular.rgb,vec3f(1.0),s.specular.w,voH,false);
         let dv=V_GGX_SmithCorrelated(alpha,noL,noV)*D_GGX_Projected(alpha*alpha,s.normal.xyz,h,noH);
         projected+=PI*f*dv*s.energy.rgb*msComp*noL;
       }
     }else if kind!=0u{
       let q=authored_independent_directional_disk(kind,s.diffuse.rgb,s.specular.rgb,s.normal.w,s.normal.xyz,s.glossy.xyz,wo,l,0.0);
       projected=PI*(q.diffuse+select(vec3f(0.0),q.specular,broadGloss));
     }
     v=sample.radiance*(projected/c)*native_micro_aperture(dot(s.normal.xyz,l),s.emission.w);
   }
   if !fgi_rgb_valid(v){return;}
   // Independent, predetermined chart sample roles. Qualification does not
   // select the favorable production radiance; producer updates each actual
   // observation with a direction independent of the current consumer coin.
   if (k&1u)==0u{qual+=v*.25;q2+=v*v*.25;}else{prod+=v*.25;}
 }
 if !fgi_rgb_valid(qual)||!fgi_rgb_valid(q2)||!fgi_rgb_valid(prod){return;}
 let se=sqrt(max(q2-qual*qual,vec3f(0.0))/3.0);
 let relative=max(max(se.r/max(qual.r,.001),se.g/max(qual.g,.001)),se.b/max(qual.b,.001));
 // Admission controls, not final image-quality thresholds. Higher observed
 // variance, older support or greater displacement requires more current
 // actual repairs; highly dissimilar directions use the full solver.
 if relative>.75{return;}
 if (relative>.30||donor.age>16u||donor.spatial>.5||!any(qual>vec3f(.001)))&&(repair&1u)==0u{return;}
 chartContribution[i]=vec4f(prod,select(1.0,2.0,!gloss||broadGloss));
}
`;}
