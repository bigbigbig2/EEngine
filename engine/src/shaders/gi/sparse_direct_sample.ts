import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { GI_LIGHT_GRID_COARSE_SPAN, GI_LIGHT_GRID_COUNTS_OFFSET,GI_LIGHT_GRID_INDICES_OFFSET,GI_LIGHT_GRID_TAIL_META_OFFSET,GI_LIGHT_GRID_TAIL_POOL_OFFSET } from "../../gpu/GiLightGridAbi.js";
import { WRF_MATERIAL_DIRECT_WGSL } from "./surface_light_response.js";

/** Actual finite-source NEE. One draw from the complete spatial light
 * domain, including all tails and the sun. Visibility is a separate real
 * segment query; the probability is not clipped or changed by visibility.
 * This is shared by sparse directional receivers, not primary light culling.
 */
export function sparseDirectSampleWgsl(group:number,base:number):string{return /* wgsl */ `
${LIGHT_ATTENUATION_WGSL}
${WRF_MATERIAL_DIRECT_WGSL}
struct SparseLightGridUniform{origin:vec4i,counts:vec4u}
struct SparseLightRecord{posOrDirType:vec4f,colorRange:vec4f,spotDirCone:vec4f,penumbraRadius:vec4f}
@group(${group}) @binding(${base}) var<uniform> sparse_grid:SparseLightGridUniform;
@group(${group}) @binding(${base+1}) var<storage,read> sparse_lights:array<SparseLightRecord>;
@group(${group}) @binding(${base+2}) var<storage,read> sparse_indices:array<u32>;
struct SparseDirectSample{rgb:vec3f,dir:vec3f,distance:f32,shadow:bool}
fn sparse_random(seed:u32)->f32{return f32(wrf_hash32(seed)>>8u)*(1.0/16777216.0);}
fn sparse_light_sample(pos:vec3f,r:WrfDirectReceiver,rec:SparseLightRecord,seed:u32)->SparseDirectSample{
 var o:SparseDirectSample;
 let tag=light_grid_decode_tag(rec.posOrDirType.w);let kind=tag&3u;
 o.shadow=light_grid_casts_shadow(rec.posOrDirType.w);
 let smoothM2=light_grid_quadratic_smooth(&sparse_indices,rec.posOrDirType.w);
 let cutoff=select(0.0,rec.colorRange.w,rec.colorRange.w>0.0&&rec.colorRange.w<1e18);
 if kind==2u{
   o.dir=normalize(rec.posOrDirType.xyz);o.distance=1e6;
   o.rgb=rec.colorRange.xyz*wrf_direct_response(r,o.dir,0.0);return o;
 }
 var source=rec.posOrDirType.xyz;
 if kind==3u{
   let right=rec.penumbraRadius.xyz;let dn=rec.spotDirCone.xyz;let up=cross(dn,right);
   let halfW=abs(rec.spotDirCone.w);let halfH=rec.penumbraRadius.w;
   let uv=vec2f(sparse_random(seed^0x917d12f3u),sparse_random(seed^0xbe76d21du))*2.0-1.0;
   source+=right*(uv.x*halfW)+up*(uv.y*halfH);
   let delta=source-pos;let d2=dot(delta,delta);if d2<=1e-10{return o;}
   let d=sqrt(d2);o.dir=delta/d;o.distance=d;
   let two=rec.spotDirCone.w<0.0;let cosL=select(max(dot(-o.dir,dn),0.0),abs(dot(-o.dir,dn)),two);
   var win=1.0;
   if cutoff>0.0{
     let pointDelta=pos-rec.posOrDirType.xyz;
     let nearest=rec.posOrDirType.xyz+right*clamp(dot(pointDelta,right),-halfW,halfW)+up*clamp(dot(pointDelta,up),-halfH,halfH);
     let t=length(nearest-pos)/cutoff;win=pow(max(0.0,1.0-t*t*t*t),2.0);
   }
   let q=light_quadratic_smooth_factor(d2,smoothM2)*win*cosL/max(d2,0.04);
   var le=rec.colorRange.xyz/(WRF_PI*select(1.0,2.0,two));
   if light_grid_has_authored_sky(rec.posOrDirType.w){
     le=light_grid_authored_sky_le(&sparse_indices,rec.posOrDirType.w,-o.dir,dn)*(4.0*halfW*halfH);
   }
   o.rgb=le*wrf_direct_response(r,o.dir,0.0)*q;return o;
 }
 let delta=source-pos;let d2=dot(delta,delta);if d2<=1e-10{return o;}
 let d=sqrt(d2);o.dir=delta/d;
 let radius=max(rec.penumbraRadius.y,0.0);o.distance=max(d-radius,0.001);
 var atten=light_sphere_distance_attenuation(d,radius,cutoff)*light_quadratic_smooth_factor(d2,smoothM2);
 if kind==1u{atten*=light_get_sphere_spot_attenuation(rec.spotDirCone.w,rec.penumbraRadius.x,dot(-o.dir,rec.spotDirCone.xyz),radius/max(d,max(radius,0.01)));}
 o.rgb=rec.colorRange.xyz*atten*wrf_direct_response(r,o.dir,asin(clamp(radius/d,0.0,1.0)));return o;
}
fn sparse_direct_sample(pos:vec3f,r:WrfDirectReceiver,sunDir:vec3f,sunIrr:vec3f,sunRadius:f32,seed:u32)->SparseDirectSample{
 let nLights=min(sparse_grid.counts.x,arrayLength(&sparse_lights));
 let dim=sparse_grid.counts.w;let k=sparse_grid.counts.z;
 var grid=nLights>16u&&dim>0u;
 var page=0u;var pc=0u;var tail=0u;var nt=0u;
 if grid{
   let half=i32(dim/2u);let c=vec3i(floor(pos/${GI_LIGHT_GRID_COARSE_SPAN}));let d=c-sparse_grid.origin.xyz;
   grid=all(d>=vec3i(-half))&&all(d<=vec3i(i32(dim)-1-half));
   if grid{
     let w=vec3u(((c%vec3i(i32(dim)))+vec3i(i32(dim)))%vec3i(i32(dim)));
     page=(w.z*dim+w.y)*dim+w.x;pc=sparse_indices[${GI_LIGHT_GRID_COUNTS_OFFSET}u+page];
     tail=sparse_indices[${GI_LIGHT_GRID_TAIL_META_OFFSET}u+2u*page];nt=sparse_indices[${GI_LIGHT_GRID_TAIL_META_OFFSET}u+2u*page+1u];
   }
 }
 let g=sparse_grid.counts.y;let gt=light_grid_global_tail_count(sparse_grid.origin.w);
 let localCount=select(nLights,pc+g+nt+gt,grid);
 let hasSun=any(sunIrr>vec3f(0.0));let n=localCount+u32(hasSun);
 var o:SparseDirectSample;if n==0u{return o;}
 // 32-bit multiplicative hash with no fixed prefix or support loss.
 let threshold=(0u-n)%n;var h=wrf_hash32(seed);
 loop{if h>=threshold{break;}h=wrf_hash32(h^0x9e3779b9u);}
 let selection=h%n;
 if hasSun&&selection==localCount{o=SparseDirectSample(sunIrr*wrf_direct_response(r,sunDir,max(sunRadius,0.0)),sunDir,1e6,true);}
 else{
   var li=selection;
   if grid{
      if selection<pc{li=sparse_indices[${GI_LIGHT_GRID_INDICES_OFFSET}u+page*k+selection];}
      else if selection<pc+g{li=sparse_indices[selection-pc];}
      else if selection<pc+g+nt{li=sparse_indices[${GI_LIGHT_GRID_TAIL_POOL_OFFSET}u+tail+selection-pc-g];}
      else{li=sparse_indices[${GI_LIGHT_GRID_TAIL_POOL_OFFSET}u+selection-pc-g-nt];}
   }
   if li>=nLights{return o;}
   o=sparse_light_sample(pos,r,sparse_lights[li],seed);
 }
 o.rgb*=f32(n);o.shadow=o.shadow&&any(o.rgb>vec3f(0.0));return o;
}
`;}
