import { giSecondaryExtendedProducerWgsl } from "./gi_secondary_extended.js";
import { giSecondaryDielectricProducerWgsl } from "./gi_secondary_dielectric.js";
import type { NativeMaterialProgram } from "../native/native_material.js";
import { AUTHORED_HEIGHT_BUMP_WGSL, AUTHORED_SPECULAR_NORMAL_WGSL } from "../authored_height_bump.js";
import { VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL } from "../virtual_texture.js";
import { giProgramNeedsSourceHeight } from "./gi_source_height_context.js";

/** Optional private actual world hit closure. Six f32 vec4s; no ordinary
 * hit ABI/route change. Status 1=qualified closure, 2=terminal emitted Le at
 * the actual ray direction, 0=unsupported/unknown (not black). */
export const GI_SECONDARY_MATERIAL_BYTES=96;
export const GI_COMPACT_MATERIAL_ARENA_MAGIC=0x47494d41;
export function giCompactMaterialArenaLayout(capacity:number,extensionCapacity:number){
  if(!Number.isSafeInteger(capacity)||capacity<1||!Number.isSafeInteger(extensionCapacity)||extensionCapacity<0||extensionCapacity>capacity)throw new RangeError("Invalid material arena dimensions");
  const baseBytes=capacity*96,extensionOffset=baseBytes,extensionBytes=extensionCapacity*96;
  const mapOffset=extensionOffset+extensionBytes,mapBytes=capacity*4,footerOffset=mapOffset+mapBytes,bytes=footerOffset+16;
  if(!Number.isSafeInteger(bytes)||bytes/4>0xffffffff)throw new RangeError("Compact material arena exceeds u32 address domain");
  return Object.freeze({capacity,extensionCapacity,baseBytes,extensionOffset,extensionBytes,mapOffset,mapBytes,footerOffset,bytes});
}
export function giCompactMaterialArenaFooter(layout:ReturnType<typeof giCompactMaterialArenaLayout>):Uint32Array{
  return Uint32Array.of(layout.capacity,layout.extensionCapacity,layout.mapOffset/4,GI_COMPACT_MATERIAL_ARENA_MAGIC);
}
/** One complete actual material storage arena: common exact closure, sparse
 * extended closures, extension owner map, immutable dimension footer. */
export function giCompactMaterialArenaWgsl(bufferName:string,writable=false):string{
  if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(bufferName))throw new RangeError("Invalid compact material arena name");
  return /* wgsl */ `
fn gi_compact_material_vec(at:u32)->vec4f{return bitcast<vec4f>(vec4u(${bufferName}[at],${bufferName}[at+1u],${bufferName}[at+2u],${bufferName}[at+3u]));}
fn gi_compact_material_dims()->vec4u{
  let n=arrayLength(&${bufferName});if n<29u{return vec4u(0u);}
  let f=vec4u(${bufferName}[n-4u],${bufferName}[n-3u],${bufferName}[n-2u],${bufferName}[n-1u]);
  if f.w!=${GI_COMPACT_MATERIAL_ARENA_MAGIC}u||f.x==0u||f.x>(n-4u)/25u||f.y>f.x||f.y>(n-4u-f.x*25u)/24u||f.z!=(f.x+f.y)*24u||f.z+f.x!=n-4u{return vec4u(0u);}
  return f;
}
fn gi_compact_material_capacity()->u32{return gi_compact_material_dims().x;}
fn gi_compact_material_at(word:u32)->GiSecondaryMaterial{return GiSecondaryMaterial(gi_compact_material_vec(word),gi_compact_material_vec(word+4u),gi_compact_material_vec(word+8u),gi_compact_material_vec(word+12u),gi_compact_material_vec(word+16u),gi_compact_material_vec(word+20u));}
fn gi_compact_material_load(lane:u32)->GiSecondaryMaterial{var m:GiSecondaryMaterial;if lane>=gi_compact_material_capacity(){return m;}return gi_compact_material_at(lane*24u);}
fn gi_compact_material_extension_slot(lane:u32)->u32{let f=gi_compact_material_dims();if lane>=f.x{return 0xffffffffu;}return ${bufferName}[f.z+lane];}
fn gi_compact_material_extension_valid(lane:u32)->bool{let f=gi_compact_material_dims();return lane<f.x&&gi_compact_material_extension_slot(lane)<f.y;}
fn gi_compact_material_extension_load(lane:u32)->GiSecondaryMaterial{var m:GiSecondaryMaterial;let f=gi_compact_material_dims();let e=gi_compact_material_extension_slot(lane);if lane>=f.x||e>=f.y{return m;}return gi_compact_material_at((f.x+e)*24u);}
${writable?`fn gi_compact_material_put4(at:u32,v:vec4f){let b=bitcast<vec4u>(v);${bufferName}[at]=b.x;${bufferName}[at+1u]=b.y;${bufferName}[at+2u]=b.z;${bufferName}[at+3u]=b.w;}
fn gi_compact_material_put(at:u32,m:GiSecondaryMaterial){gi_compact_material_put4(at,m.diffuse);gi_compact_material_put4(at+4u,m.specular);gi_compact_material_put4(at+8u,m.normal);gi_compact_material_put4(at+12u,m.glossy);gi_compact_material_put4(at+16u,m.emission);gi_compact_material_put4(at+20u,m.energy);}
fn gi_compact_material_store(lane:u32,m:GiSecondaryMaterial){if lane<gi_compact_material_capacity(){gi_compact_material_put(lane*24u,m);}}
fn gi_compact_material_extension_clear(lane:u32){let f=gi_compact_material_dims();if lane<f.x{${bufferName}[f.z+lane]=0xffffffffu;}}
fn gi_compact_material_extension_store(lane:u32,slot:u32,m:GiSecondaryMaterial)->bool{
  let f=gi_compact_material_dims();if lane>=f.x{return false;}if slot>=f.y{${bufferName}[f.z+lane]=0xfffffffeu;return false;}
  gi_compact_material_put((f.x+slot)*24u,m);${bufferName}[f.z+lane]=slot;return true;
}`:""}
`;
}
export const GI_SECONDARY_MATERIAL_WGSL=/* wgsl */ `
struct GiSecondaryMaterial {
  diffuse:vec4f,   // diffuse RGB / EON roughness
  specular:vec4f,  // ordinary unquantized F0 / F90; independent glossy RGB / 0
  normal:vec4f,    // actual mapped diffuse normal / physical roughness
  glossy:vec4f,    // actual glossy normal / independent distribution bitcast
  emission:vec4f,  // actual emitted radiance RGB / material occlusion
  energy:vec4f,    // energy compensation RGB / status
}
fn gi_secondary_finite3(v:vec3f)->bool {return all(abs(v)<=vec3f(3.402823466e38));}
`;

/** It evaluates the actual routed Native graph exactly once. Unlike legacy
 * hit material packing, no RGB8/sqrt encoding or direction-independent
 * normal/Le approximation is used. Unsupported closure families stay unknown. */
export function giSecondaryHitMaterialWgsl(program:NativeMaterialProgram):string{
  const height=giProgramNeedsSourceHeight(program);
  const scalar=(name:string,fallback:string)=>program.outputs[name]?.[0]===undefined?fallback:`values[${program.outputs[name]![0]}u]`;
  const vector=(name:string,fallback:string)=>{
    const out=program.outputs[name];
    return out?.length===3?`vec3f(${out.map(id=>`values[${id}u]`).join(",")})`:fallback;
  };
  const sourceNormal=(lobe:string)=>program.outputs["_eeClosure"+lobe+"Height"]===undefined?"baseNormal":
    `ee_authored_height_normal(baseNormal,context.attributes.geometric.xyz,context.attributes.normal.xyz,
      ${program.pointHeight?`select(${vector("_eeClosure"+lobe+"Height","vec3f(0.0)")},vec3f(0.0,${vector("_eeClosure"+lobe+"Height","vec3f(0.0)")}.yz*${program.outputs._eeClosureObjectDisplacement!==undefined?"0.1":"1.0"}),context.attributes.normal.w==2.0)`:vector("_eeClosure"+lobe+"Height","vec3f(0.0)")},${scalar("_eeClosure"+lobe+"Strength","0.0")},
      ${scalar("_eeClosure"+lobe+"Distance","0.0")}${program.outputs._eeClosureObjectDisplacement!==undefined?"*context.attributes.geometric.w,0.1":",1.0"})`;
  return /* wgsl */ `
${program.virtualTextures?VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL:""}
${program.source}
${height?AUTHORED_HEIGHT_BUMP_WGSL:""}
${(program.outputs._eeClosureDistribution!==undefined||program.secondaryDielectric&&program.outputs._eeAuthoredDeltaGlass!==undefined)?AUTHORED_SPECULAR_NORMAL_WGSL:""}
${program.secondaryExtended?"var<private> gi_secondary_extension:GiSecondaryMaterial;":""}
fn gi_hit_material_secondary(base:u32,inputs:NativeMaterialInputs,hit:GiSceneHit,context:GiSceneHit)->GiSecondaryMaterial{
  var unknown:GiSecondaryMaterial;
  ${program.pointHeight?`var values:array<f32,${Math.max(1,program.outputCount)}>;
  if(context.attributes.normal.w==2.0){values=native_material_evaluate_point(base,inputs);if(!native_point_height_valid){return unknown;}}
  else{values=native_material_evaluate(base,inputs);}`:"let values=native_material_evaluate(base,inputs);"}
  let baseNormal=hit.attributes.normal.xyz;
  ${(program.terminalAuthoredSky&&program.outputs.emissive!==undefined)||program.secondaryTerminalUnlit?`
    let le=${vector(program.secondaryTerminalUnlit?"baseColor":"emissive","vec3f(0.0)")};
    if(!gi_secondary_finite3(le)||any(le<vec3f(0.0))){return unknown;}
    return GiSecondaryMaterial(vec4f(0.0),vec4f(0.0),vec4f(baseNormal,0.0),vec4f(baseNormal,bitcast<f32>(${program.secondaryTerminalUnlit?"4u":"3u"})),
      vec4f(le,1.0),vec4f(1.0,1.0,1.0,2.0));
  `:program.outputs._eeClosureDistribution!==undefined?`
    let diffuse=${vector("_eeClosureDiffuse","vec3f(0.0)")};
    let glossy=${vector("_eeClosureGlossy","vec3f(0.0)")};
    let rough=${scalar("_eeClosureRoughness","0.0")};
    let kindValue=${scalar("_eeClosureDistribution","0.0")};
    let kind=u32(kindValue);
    let nd=${sourceNormal("Diffuse")};
    let ng=ee_authored_valid_specular_normal(hit.attributes.geometric.xyz,gi_hit_ray_outgoing(hit),${sourceNormal("Glossy")});
    if(!gi_secondary_finite3(diffuse)||!gi_secondary_finite3(glossy)||any(diffuse<vec3f(0.0))||any(glossy<vec3f(0.0))||
      !(rough>=0.0&&rough<=1.0)||!((kind==1u||kind==2u)&&kindValue==f32(kind))||
      !gi_secondary_finite3(nd)||!gi_secondary_finite3(ng)||dot(nd,nd)<0.999||dot(ng,ng)<0.999){return unknown;}
    return GiSecondaryMaterial(vec4f(diffuse,0.0),vec4f(glossy,0.0),vec4f(nd,rough),
      vec4f(ng,bitcast<f32>(kind)),vec4f(0.0,0.0,0.0,1.0),vec4f(1.0));
  `:`
    // Same physical ordinary base closure as NativeSurface. Positive
    // unsupported lobes fail closed;
    // they are not folded into one approximate base lobe.
    let coat=clamp(${scalar("coatWeight","0.0")},0.0,1.0);
    let thinFilm=clamp(${scalar("thinFilmWeight","0.0")},0.0,1.0);
    let fuzz=clamp(${scalar("fuzzWeight","0.0")},0.0,1.0);
    let aniso=clamp(${scalar("anisotropyStrength","0.0")},0.0,1.0);
    let trans=clamp(${scalar("translucencyWeight","0.0")},0.0,1.0);
    // A positive dielectric transmission is consumed by its actual Native
    // dielectric producer below, not by the ordinary reflective closure.
    let transmission=${scalar("transmission","0.0")};
    let f82=clamp(${vector("f82Tint","vec3f(1.0)")},vec3f(0.0),vec3f(1.0));
    if(!(thinFilm==0.0&&fuzz==0.0&&trans==0.0&&${program.secondaryDielectric ? "transmission>=0.0&&transmission<=1.0" : "transmission==0.0"})){return unknown;}
    ${program.secondaryExtended?"": "if(!(coat==0.0&&aniso==0.0&&all(f82==vec3f(1.0)))){return unknown;}"}
    let color=max(${vector("baseColor","vec3f(1.0)")},vec3f(0.0));
    let metallic=clamp(${scalar("metallic","0.0")},0.0,1.0);
    let ior=max(${scalar("ior","1.5")},1.0);
    let d=(ior-1.0)/(ior+1.0);
    let sourceSpecWeight=clamp(${scalar("specularWeight","1.0")},0.0,1.0);
    let sourceBaseF90=mix(sourceSpecWeight,1.0,metallic);
    let dielectric=min(vec3f(d*d)*max(${vector("specularColor","vec3f(1.0)")},vec3f(0.0)),vec3f(1.0))*
      clamp(${scalar("specularWeight","1.0")},0.0,1.0);
    let f0=mix(dielectric,min(color,vec3f(1.0)),metallic);
    let ts=${vector("normalTS","vec3f(0.0,0.0,1.0)")};
    let validTS=${scalar("normalTSValidity","1.0")}>0.5;
    let tangent=hit.attributes.tangent;
    let basis=mat3x3f(tangent.xyz,cross(baseNormal,tangent.xyz)*tangent.w,baseNormal);
    let raw=select(baseNormal,basis*ts,validTS);
    let l2=dot(raw,raw);
    let n=select(baseNormal,raw*inverseSqrt(max(l2,1.0e-30)),l2>1.0e-20&&l2<1.0e20);
    let rawLen=clamp(length(ts),0.1,1.0);
    let variance=min(0.18,select(0.0,0.25*max(0.0,(1.0-rawLen)/rawLen-0.001),validTS));
    let sourceRough=clamp(${scalar("roughness","1.0")},0.002,1.0);
    let a=sourceRough*sourceRough;
    let rough=clamp(sqrt(sqrt(a*a+variance)),0.002,1.0);
    let eon=clamp(${scalar("diffuseRoughness","0.0")},0.0,1.0);
    let le=max(${vector("emissive","vec3f(0.0)")},vec3f(0.0));
    let ao=clamp(${scalar("occlusion","1.0")},0.0,1.0);
    let diffuse=color*(1.0-metallic);
    if(!gi_secondary_finite3(diffuse)||!gi_secondary_finite3(f0)||!gi_secondary_finite3(n)||dot(n,n)<0.999||
      !gi_secondary_finite3(le)||!(rough>=0.002&&rough<=1.0)||!(eon>=0.0&&eon<=1.0)||!(ao>=0.0&&ao<=1.0)){return unknown;}
    ${program.secondaryDielectric
      ? giSecondaryDielectricProducerWgsl(program)
      : `${program.secondaryExtended ? `if(coat>0.0||aniso>0.0||any(f82!=vec3f(1.0))){
      ${giSecondaryExtendedProducerWgsl(program)}
    }` : ""}
    return GiSecondaryMaterial(vec4f(diffuse,eon),vec4f(f0,sourceBaseF90),vec4f(n,rough),vec4f(n,0.0),vec4f(le,ao),vec4f(1.0));`}
  `}
}
`;
}
