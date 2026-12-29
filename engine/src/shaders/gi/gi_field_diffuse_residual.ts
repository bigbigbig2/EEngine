import {GI_SELECTED_EVENT_HEADER_WORDS} from "./gi_scene_query.js";
/** Private lifetime alias: current broad selection owns words [0,N+16).
 * Terminal/seed own exactly 3*N words after it. The sign bit of finite
 * nonnegative R is a valid marker, G marks completed diffuse, B marks
 * a genuinely pending forward-only singular source unless G is set as well.
 * R+G+B marks all broad indirect lobes paid, actual current NEE remains. True zero stays valid.
 * Raw output, prior PathID and the actual route prefix never change. */
export const GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES=GI_SELECTED_EVENT_HEADER_WORDS*4;
export function giFieldDiffuseResidualWgsl(buffer:string,writer:boolean):string{
 if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(buffer))throw new RangeError("invalid residual arena");
 return /* wgsl */`
fn gi_diffuse_residual_index(lane:u32)->u32{return wave.y+${GI_SELECTED_EVENT_HEADER_WORDS}u+lane*3u;}
${writer?`
fn gi_diffuse_residual_clear(lane:u32){
 let b=gi_diffuse_residual_index(lane);if lane<wave.y&&b+2u<arrayLength(&${buffer}){${buffer}[b]=0u;}
}
fn gi_diffuse_residual_pending(lane:u32){
 let b=gi_diffuse_residual_index(lane);if lane<wave.y&&b+2u<arrayLength(&${buffer}){${buffer}[b]=0x80000000u;${buffer}[b+1u]=0u;${buffer}[b+2u]=0x80000000u;}
}
fn gi_diffuse_residual_full(lane:u32,rgb:vec3f){
 let b=gi_diffuse_residual_index(lane);if lane>=wave.y||b+2u>=arrayLength(&${buffer})||
    !all(rgb>=vec3f(0))||!all(rgb<=vec3f(3.402823466e38)){return;}
 let v=bitcast<vec3u>(rgb)&vec3u(0x7fffffffu);
 ${buffer}[b]=v.x|0x80000000u;${buffer}[b+1u]=v.y|0x80000000u;${buffer}[b+2u]=v.z|0x80000000u;
}
fn gi_diffuse_residual_write(lane:u32,rgb:vec3f,diffuseCovered:bool){
 let b=gi_diffuse_residual_index(lane);if lane>=wave.y||b+2u>=arrayLength(&${buffer})||
    !all(rgb>=vec3f(0))||!all(rgb<=vec3f(3.402823466e38)){return;}
 let v=bitcast<vec3u>(rgb)&vec3u(0x7fffffffu);
 ${buffer}[b]=v.x|0x80000000u;${buffer}[b+1u]=v.y|select(0u,0x80000000u,diffuseCovered);${buffer}[b+2u]=v.z;
}
`:`
fn gi_diffuse_residual_read(lane:u32)->vec4f{
 let b=gi_diffuse_residual_index(lane);if lane>=wave.y||b+2u>=arrayLength(&${buffer}){return vec4f(0);}
 let r=${buffer}[b];if (r&0x80000000u)==0u{return vec4f(0);}
 let g=${buffer}[b+1u];let v=${buffer}[b+2u];
 if (v&0x80000000u)!=0u&&(g&0x80000000u)==0u{return vec4f(0.0,0.0,0.0,3.0);}
 let rgb=bitcast<vec3f>(vec3u(r&0x7fffffffu,g&0x7fffffffu,v&0x7fffffffu));
 if !all(rgb>=vec3f(0))||!all(rgb<=vec3f(3.402823466e38)){return vec4f(0);}
 return vec4f(rgb,select(select(2.0,1.0,(g&0x80000000u)!=0u),4.0,(v&0x80000000u)!=0u));
}
`}
`;
}
