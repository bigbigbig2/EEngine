import type { NativeMaterialProgram } from "../native/native_material.js";

/** Optional exact source-closure extension. The existing 96-byte base row is
 * retained. Only scenes with an admitted extended route need a second logical
 * row per active hit. A kind 5 base row owns a tail at logicalCount+index.
 * Tail using the same 96-byte row layout:
 *   diffuse:  coat normal.xyz / weight
 *   specular: coat tint.rgb / roughness
 *   normal:   anisotropy tangent.xyz / strength
 *   glossy:   F82 tint.rgb / coat IOR
 *   emission: coat darkening / reserved.xyz
 *   energy:   reserved
 * There is no quantization and no extra storage binding. Positive unsupported
 * thin-film, fuzz, translucency and transmission still fail closed.
 */
export const GI_SECONDARY_EXTENDED_KIND=5;

/** Code inserted only in an actual extended Native evaluator. It relies on
 * the already evaluated canonical source values and the same mapped normal,
 * tangent basis and normal-map variance as the base world closure. */
export function giSecondaryExtendedProducerWgsl(program:NativeMaterialProgram):string{
  const scalar=(name:string,fallback:string)=>program.outputs[name]?.[0]===undefined?fallback:`values[${program.outputs[name]![0]}u]`;
  const vector=(name:string,fallback:string)=>{
    const out=program.outputs[name];
    return out?.length===3?`vec3f(${out.map(id=>`values[${id}u]`).join(",")})`:fallback;
  };
  return /* wgsl */ `
    let coatRaw=clamp(${scalar("coatRoughness","1.0")},0.002,1.0);
    let coatAlpha=coatRaw*coatRaw;
    let coatRough=clamp(sqrt(sqrt(coatAlpha*coatAlpha+variance)),0.002,1.0);
    let coatR2=coatRough*coatRough;
    let baseR2=rough*rough;
    let effectiveRough=select(rough,clamp(sqrt(sqrt(baseR2*baseR2+2.0*coat*coatR2*coatR2)),0.002,1.0),coat>0.0);
    let coatTS=${vector("coatNormalTS","vec3f(0.0,0.0,1.0)")};
    let coatRawN=basis*coatTS;
    let coatL2=dot(coatRawN,coatRawN);
    let coatN=select(baseNormal,coatRawN*inverseSqrt(max(coatL2,1.0e-30)),${scalar("coatNormalTSValidity","1.0")}>0.5&&coatL2>1.0e-20&&coatL2<1.0e20);
    let tRaw=tangent.xyz-n*dot(n,tangent.xyz);
    let tL2=dot(tRaw,tRaw);
    let t0=select(tangent.xyz,tRaw*inverseSqrt(max(tL2,1.0e-30)),tL2>1.0e-20&&tL2<1.0e20);
    let anisoRotation=${scalar("anisotropyRotation","0.0")}*6.28318530718;
    let anisoT=t0*cos(anisoRotation)+cross(n,t0)*sin(anisoRotation);
    let at2=dot(anisoT,anisoT);
    let anisoTangent=select(t0,anisoT*inverseSqrt(max(at2,1.0e-30)),at2>1.0e-20&&at2<1.0e20);
    let coatTint=clamp(${vector("coatTint","vec3f(1.0)")},vec3f(0.0),vec3f(1.0));
    let coatIor=clamp(${scalar("coatIor","1.5")},1.0,2.5);
    let coatDarkening=clamp(${scalar("coatDarkening","1.0")},0.0,1.0);
    if(!(effectiveRough>=0.002&&effectiveRough<=1.0)||!(coatRough>=0.002&&coatRough<=1.0)||
      !gi_secondary_finite3(coatN)||dot(coatN,coatN)<0.999||
      !gi_secondary_finite3(coatTint)||!(coatIor>=1.0&&coatIor<=2.5)||!(coatDarkening>=0.0&&coatDarkening<=1.0)||
      !gi_secondary_finite3(f82)||!gi_secondary_finite3(anisoTangent)||
      (aniso>0.001&&dot(anisoTangent,anisoTangent)<0.999)){return unknown;}
    var extension:GiSecondaryMaterial;
    extension.diffuse=vec4f(coatN,coat);
    extension.specular=vec4f(coatTint,coatRough);
    extension.normal=vec4f(anisoTangent,aniso);
    extension.glossy=vec4f(f82,coatIor);
    extension.emission=vec4f(coatDarkening,0.0,0.0,0.0);
    gi_secondary_extension=extension;
    return GiSecondaryMaterial(vec4f(diffuse,eon),vec4f(f0,sourceBaseF90),vec4f(n,effectiveRough),
      vec4f(n,bitcast<f32>(${GI_SECONDARY_EXTENDED_KIND}u)),vec4f(le,ao),vec4f(1.0));
  `;
}

/** Shared exact Native material reconstruction. Call only for a qualified
 * kind-5 record with its actual tail. Existing base/independent routes
 * retain their old field mapping, not a fake coat approximation. */
export const GI_SECONDARY_EXTENDED_BRDF_WGSL=/* wgsl */ `
fn gi_secondary_extended_valid(e:GiSecondaryMaterial)->bool{
 let a=dot(e.diffuse.xyz,e.diffuse.xyz);
 return a>0.999&&a<1.001&&e.diffuse.w>=0.0&&e.diffuse.w<=1.0&&
  all(e.specular.xyz>=vec3f(0.0))&&all(e.specular.xyz<=vec3f(1.0))&&e.specular.w>0.0&&e.specular.w<=1.0&&
  e.normal.w>=0.0&&e.normal.w<=1.0&&
  all(e.glossy.xyz>=vec3f(0.0))&&all(e.glossy.xyz<=vec3f(1.0))&&e.glossy.w>=1.0&&e.glossy.w<=2.5&&
  e.emission.x>=0.0&&e.emission.x<=1.0;
}
fn gi_secondary_apply_extended(m:ptr<function,StandardMaterial>,e:GiSecondaryMaterial){
  (*m).coatNormal=e.diffuse.xyz;(*m).coatFactor=e.diffuse.w;
  (*m).coatTint=e.specular.xyz;(*m).coatRoughness=e.specular.w;
  (*m).anisoTangent=e.normal.xyz;(*m).anisotropyStrength=e.normal.w;
  (*m).f82Tint=e.glossy.xyz;(*m).coatIor=e.glossy.w;
  (*m).coatDarkening=e.emission.x;
  (*m).independentKind=0u;
}
// Exact projected solid angle of the complete Native response, including
// attenuation by the upper interface and independently oriented coat normal.
fn gi_secondary_extended_weight(m:StandardMaterial,g:SurfaceGeometry,l:vec3f)->vec3f{
  if dot(g.geometric_normal,l)<=0.0{return vec3f(0.0);}
  let response=prepare_direct_physical(l,g,m);
  var reflected:ReflectedLight;
  apply_direct_physical(vec3f(1.0),response,&reflected);
  return reflected.diffuse+reflected.specular;
}
`;
