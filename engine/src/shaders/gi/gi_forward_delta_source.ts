import {LIGHT_ATTENUATION_WGSL} from "../light_attenuation.js";
import {FOG_LIGHT_AIR_TRANSMITTANCE_WGSL} from "../atmosphere/fog_analytic_extinction.js";

// Private producer profile: present grid, actual directional environment,
// and physical clear-sky disk separate from the regular sky map.
export const GI_DELTA_SOURCE_GRID=1;
export const GI_DELTA_SOURCE_CELESTIAL=2;
export const GI_DELTA_SOURCE_CLEAR_SKY=4;
export const GI_DELTA_SOURCE_ENABLED=8;

/** Same real emitter geometry/range/source partition as the delta terminal.
 * Consumes the actual pre-segment path state and returns independent source
 * contribution in units of segment S, not already multiplied by beta. */
export function giForwardDeltaSourceWgsl(profile:number,dielectric:boolean,options:{medium?:boolean;bindGrid?:boolean}={}):string{const medium=options.medium!==false,bindGrid=options.bindGrid!==false;const code=/*wgsl*/`
${medium?FOG_LIGHT_AIR_TRANSMITTANCE_WGSL:""}
fn fgi_delta_finite_T(index:u32,origin:vec3f,point:vec3f)->vec4f{
 let v=point-origin;let dist=length(v);if !(dist>=0.0&&dist<1e20){return vec4f(0);}
 ${dielectric?`let solid=fgi_load_medium(index);if !gi_medium_valid(solid,cfg.flags.z){return vec4f(0);}
 if solid.header.x>0u{return gi_medium_beer(solid,dist,cfg.flags.z);}`:""}
 if dist==0.0{return vec4f(1);}
 ${medium?"return fog_light_source_transmittance(origin,v/dist,dist,fog,env,trans,lut_sampler);":"return vec4f(1);"}
}
${profile&GI_DELTA_SOURCE_GRID? `${bindGrid?`${LIGHT_ATTENUATION_WGSL}
struct FgiGrid {origin:vec4i,counts:vec4u}
struct FgiGridLight {posOrDirType:vec4f,colorRange:vec4f,spotDirCone:vec4f,penumbraRadius:vec4f}
@group(2) @binding(0) var<uniform> sourceGrid:FgiGrid;
@group(2) @binding(1) var<storage,read> sourceRecords:array<FgiGridLight>;
@group(2) @binding(2) var<storage,read> sourceData:array<u32>;`:""}
fn fgi_delta_source_matches_placement(rec:FgiGridLight,hitP:vec3f)->bool{
 let dir=rec.spotDirCone.xyz;let right=rec.penumbraRadius.xyz;let up=cross(dir,right);
 let h=hitP-rec.posOrDirType.xyz;let tolerance=0.0001+length(hitP)*1.0e-6;
 return abs(dot(h,dir))<=tolerance&&abs(dot(h,right))<=abs(rec.spotDirCone.w)+tolerance&&abs(dot(h,up))<=rec.penumbraRadius.w+tolerance;
}
// Evaluates analytic emitter surface radiance Le intersected along a Dirac
// delta ray segment (0, lim]. Returns vec4f(totalLe, 1.0) on exact evaluation,
// or vec4f(0.0, 0.0, 0.0, -1.0) when a singular directional overlap or active
// heterogeneous gas segment lacks a finite closed-form density.
fn fgi_delta_grid_eval(index:u32,origin:vec3f,ray:GiSceneRay,hit:GiSceneHit)->vec4f{
 let lim=select(ray.directionFar.w,hit.surface.x,hit.identity.x==1u);let p=ray.originNear.xyz;let d=ray.directionFar.xyz;
 var totalLe=vec3f(0.0);
 if sourceGrid.counts.x>arrayLength(&sourceRecords){return vec4f(0.0,0.0,0.0,-1.0);}
 for(var i=0u;i<sourceGrid.counts.x;i++){
   let src=sourceRecords[i];let kind=light_grid_decode_tag(src.posOrDirType.w)&3u;
   if !any(src.colorRange.xyz>vec3f(0.0))&&!light_grid_has_authored_sky(src.posOrDirType.w){continue;}
   if kind==2u{if hit.identity.x==0u&&all(cross(normalize(src.posOrDirType.xyz),d)==vec3f(0))&&dot(normalize(src.posOrDirType.xyz),d)>0.0{return vec4f(0.0,0.0,0.0,-1.0);}continue;}
   let quadraticSmooth=light_grid_quadratic_smooth(&sourceData,src.posOrDirType.w);
   if kind<2u{
     let r=max(0.0,src.penumbraRadius.y);
     // Singular 0-radius point lights have zero solid-angle measure.
     if !(r>0.0){continue;}
     let centerDistance=length(src.posOrDirType.xyz-p);
     let tHit=light_finite_sphere_ray_hit_t(p,d,src.posOrDirType.xyz,r,quadraticSmooth);
     if !(tHit>0.0&&tHit<=lim){continue;}
     var le=light_finite_sphere_delta_le(centerDistance,tHit,src.colorRange.xyz,r,src.colorRange.w,quadraticSmooth);
     if kind==1u{le*=light_get_spot_attenuation(src.spotDirCone.w,src.penumbraRadius.x,dot(-d,src.spotDirCone.xyz));}
     if !any(le>vec3f(0.0)){continue;}
     if !all(le>=vec3f(0.0))||!all(le<=vec3f(3.402823466e38)){return vec4f(0.0,0.0,0.0,-1.0);}
     let T=fgi_delta_finite_T(index,origin,p+d*tHit);if T.w!=1.0{return vec4f(0.0,0.0,0.0,-1.0);}
     totalLe+=T.rgb*le;continue;
   }
   let n=src.spotDirCone.xyz;let two=src.spotDirCone.w<0.0;
   let halfW=abs(src.spotDirCone.w);let halfH=src.penumbraRadius.w;
   let a=dot(d,n);if abs(a)<=1.0e-8||(!two&&a>=0.0){continue;}
   let t=dot(src.posOrDirType.xyz-p,n)/a;let q=p+d*t;
   if t>0.0&&t<=lim&&fgi_delta_source_matches_placement(src,q){
     // An actual authored terminal hit with the same placement consumes full
     // Le along the delta branch, no duplicated analytic contribution.
     let idx=light_grid_authored_coverage_record(&sourceData,sourceGrid.origin.w,hit.identity.z,hit.geometry.z);
     if hit.identity.x==1u&&idx==i&&light_grid_has_authored_sky(src.posOrDirType.w)&&abs(t-lim)<0.001{continue;}
     let right=src.penumbraRadius.xyz;let up=cross(n,right);let rel=p-src.posOrDirType.xyz;
     var window=1.0;
     if src.colorRange.w>0.0&&src.colorRange.w<1.0e18{
       let nearest=src.posOrDirType.xyz+right*clamp(dot(rel,right),-halfW,halfW)+up*clamp(dot(rel,up),-halfH,halfH);
       let ratio=dot(nearest-p,nearest-p)/(src.colorRange.w*src.colorRange.w);
       let w=max(0.0,1.0-ratio*ratio);window=w*w;
     }
     let factor=window*light_quadratic_smooth_factor(t*t,quadraticSmooth);
     if !(factor>0.0){continue;}
     let area=4.0*halfW*halfH;
     if !(area>0.0){return vec4f(0.0,0.0,0.0,-1.0);}
     var le=src.colorRange.xyz*(factor/(area*3.141592653589793*select(1.0,2.0,two)));
     if light_grid_has_authored_sky(src.posOrDirType.w){
       le=light_grid_authored_sky_le(&sourceData,src.posOrDirType.w,-d,n)*factor;
     }
     if !all(le>=vec3f(0.0))||!all(le<=vec3f(3.402823466e38)){return vec4f(0.0,0.0,0.0,-1.0);}
     let T=fgi_delta_finite_T(index,origin,q);if T.w!=1.0{return vec4f(0.0,0.0,0.0,-1.0);}
     totalLe+=T.rgb*le;
   }
 }
 if !all(totalLe>=vec3f(0.0))||!all(totalLe<=vec3f(3.402823466e38)){return vec4f(0.0,0.0,0.0,-1.0);}
 return vec4f(totalLe,1.0);
}
`:""}
fn fgi_delta_disk_contains(center:vec3f,d:vec3f,radius:f32)->bool{
 let c=cross(normalize(center),d);let r=sin(radius);
 return dot(center,d)>0.0&&dot(c,c)<=r*r;
}
fn fgi_delta_celestial_eval(index:u32,origin:vec3f,d:vec3f)->vec4f{
 var result=vec3f(0);
 ${profile&GI_DELTA_SOURCE_CELESTIAL?`
 ${!medium?"if (wave.w&16u)==0u{return vec4f(0,0,0,1);}":""}
 let authored=env.ground_sun_transmittance.w>0.5;
 let sun=atmosphere_sun_direct_irradiance(origin,env,trans,lut_sampler);
 if authored&&any(sun>vec3f(0))&&all(cross(normalize(env.sun_direction_world),d)==vec3f(0))&&dot(env.sun_direction_world,d)>0.0{return vec4f(0,0,0,-1);}
 if !authored{
   let moon=atmosphere_moon_direct_irradiance(origin,env,trans,lut_sampler);
   let hitSun=any(sun>vec3f(0))&&fgi_delta_disk_contains(env.sun_direction_world,d,.004675);
   let hitMoon=any(moon>vec3f(0))&&fgi_delta_disk_contains(env.moon_direction_world,d,.00455);
   if hitSun||hitMoon{
     ${profile&GI_DELTA_SOURCE_CLEAR_SKY?`
     ${dielectric?`if fgi_medium_header(index).x>0u{return vec4f(0,0,0,-1);}`:""}
     ${medium?"let T=fog_light_solar_transmittance(origin,d,fog);if T.w!=1.0{return vec4f(0,0,0,-1);}":"if (wave.w&2048u)!=0u||textureDimensions(environment_map,0).x>1u{return vec4f(0,0,0,-1);}let T=vec4f(1);"}
     // The actual NEE disk measure uses E=Le*pi*sin(radius)^2.
     // Irradiance already contains physical Air; only gas T here.
     let a=sin(.004675);let b=sin(.00455);
     result=T.rgb*(select(vec3f(0),sun/(3.141592653589793*a*a),hitSun)+select(vec3f(0),moon/(3.141592653589793*b*b),hitMoon));`:"return vec4f(0,0,0,-1);"}
   }
 }`:""}
 if !fgi_rgb_valid(result){return vec4f(0,0,0,-1);}
 return vec4f(result,1);
}
fn fgi_delta_source_before_medium(index:u32,origin:vec3f,ray:GiSceneRay,hit:GiSceneHit)->vec4f{
 if fgi_throughput(index).w!=2.0{return vec4f(0,0,0,1);}
 if hit.identity.x>1u{return vec4f(0,0,0,-1);}
 var source=vec3f(0);
 ${profile&GI_DELTA_SOURCE_GRID?`let local=fgi_delta_grid_eval(index,origin,ray,hit);if local.w!=1.0{return local;}source+=local.rgb;`:""}
 if hit.identity.x==0u{let sky=fgi_delta_celestial_eval(index,origin,ray.directionFar.xyz);if sky.w!=1.0{return sky;}source+=sky.rgb;}
 if !fgi_rgb_valid(source){return vec4f(0,0,0,-1);}
 return vec4f(source,1);
}
// Atomic at lane scope: one actual apply owns S+source and the original T.
// Unknown source publishes no partial L and cannot enter a debt retry.
${medium?`fn fgi_apply_delta_segment(index:u32,origin:vec3f,ray:GiSceneRay,hit:GiSceneHit,s:vec3f,t:vec3f,tag:f32,primary:bool){
 let source=fgi_delta_source_before_medium(index,origin,ray,hit);
 if source.w!=1.0||!fgi_rgb_valid(s+source.rgb){fgi_set_state_x(index,3u);return;}
 fgi_apply_segment(index,s+source.rgb,t,tag,false);
}`:""}
`;return medium?code:code.replace(/\bcfg\.flags\.z\b/g,"wave.z").replace(/\benv\b/g,"atmosphere").replace(/\btrans\b/g,"transmittance").replace(/\blut_sampler\b/g,"atmosphere_sampler");}
