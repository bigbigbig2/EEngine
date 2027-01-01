import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import type { NativeMaterialProgram } from "../native/native_material.js";
import { AUTHORED_HEIGHT_OUTPUT, AUTHORED_HEIGHT_STRENGTH, AUTHORED_HEIGHT_DISTANCE, AUTHORED_DELTA_GLASS_OUTPUT } from "../../material/InternalAuthoredHeightMaterial.js";
export const GI_SECONDARY_DIELECTRIC_KIND=6;
export const GI_SECONDARY_DELTA_DIELECTRIC_KIND=7;

/** Exact private source words shared by production publication and source oracle. */
export function giSecondaryOpticsWords(optics:Readonly<{
  sigmaA:readonly [number,number,number];ior:number;transmission?:number;
  minSlabThicknessM:number;dispersion?:number;
}>,standardThinCoat=false):Float32Array {
  if(optics.transmission===undefined)throw new Error("Missing actual dielectric optics source");
  return Float32Array.of(...optics.sigmaA,optics.ior,optics.transmission,optics.minSlabThicknessM,optics.dispersion??0,Number(standardThinCoat));
}

/** Optional dielectric tail (same 96B conditional logical row):
 * diffuse.rgb = exact authored baseColor, w=transmission
 * specular.rgb = Beer-Lambert sigma_a, w=IOR
 * normal.x = authored thickness intent (NOT travel length), y=dispersion,
 * z=authenticated ordinary StandardMaterial thin-wall semantics (1 only
 * when its actual thickness_factor is zero; authored Blender delta Glass
 * is an interface and never reclassified as a glTF thin sheet).
 * For authenticated standard thin glTF coating, glossy = coat N/weight,
 * emission.w = coat perceptual roughness (positive); other lanes reserved.
 * Actual boundary identity and winding are the
 * GiSceneHit's instance ordinal/material slot and surface.w. Never infer
 * entry/exit from a shading normal or camera.
 */
export function giSecondaryDielectricProducerWgsl(program:NativeMaterialProgram):string{
  const scalar=(name:string,fallback:string)=>program.outputs[name]?.[0]===undefined?fallback:`values[${program.outputs[name]![0]}u]`;
  const vector=(name:string,fallback:string)=>{
    const out=program.outputs[name];return out?.length===3?`vec3f(${out.map(id=>`values[${id}u]`).join(",")})`:fallback;
  };
  const source=program.constants.length+2+Math.max(1,program.inputCount)*4;
  const constant=(i:number)=>`native_material_constant(base,${source+i}u)`;
  const delta=program.outputs[AUTHORED_DELTA_GLASS_OUTPUT]!==undefined;
  const height=program.outputs[AUTHORED_HEIGHT_OUTPUT]!==undefined;
  return /* wgsl */ `
    // Actual narrow supported source domain: ordinary nonmetal dielectric
    // or authenticated pure Glass. Never relabel alpha-blended, extended
    // coated, dispersed or other unsupported optical closures.
    let sigma=vec3f(${constant(0)},${constant(1)},${constant(2)});
    let publishedIor=${constant(3)};
    let publishedT=${constant(4)};
    // StandardMaterial and authenticated authored sources currently publish
    // specular transmission as a real scalar. When the Native graph owns a
    // transmission output, it is already the complete authored amount at
    // this hit (not a texture multiplier for the published scalar).
    let glassT=${program.outputs.transmission!==undefined?"transmission":"publishedT"};
    let thicknessIntent=${constant(5)};
    let dispersion=${constant(6)};
    let standardThinCoat=${constant(7)}==1.0;
    let thin=${delta?"false":"thicknessIntent==0.0"};
    let glassIor=${scalar("ior","publishedIor")};
    // Preserve zero roughness as an actual discrete interface, rather than
    // manufacturing a finite lobe. Finite standard lobes use the same
    // measured normal-map footprint variance as the ordinary Native closure.
    let authoredRough=${scalar("roughness","1.0")};
    let glassA=authoredRough*authoredRough;
    let glassRough=${delta?"authoredRough":"min(max(authoredRough,sqrt(sqrt(glassA*glassA+variance))),1.0)"};
    let glassAlpha=${scalar("alpha","1.0")};
    let glassNSource=${height?`ee_authored_height_normal(baseNormal,context.attributes.geometric.xyz,context.attributes.normal.xyz,
      ${program.pointHeight?`select(${vector(AUTHORED_HEIGHT_OUTPUT,"vec3f(0.0)")},vec3f(0.0,${vector(AUTHORED_HEIGHT_OUTPUT,"vec3f(0.0)")}.yz),context.attributes.normal.w==2.0)`:vector(AUTHORED_HEIGHT_OUTPUT,"vec3f(0.0)")},${scalar(AUTHORED_HEIGHT_STRENGTH,"0.0")},
      ${scalar(AUTHORED_HEIGHT_DISTANCE,"0.0")},1.0)`:"n"};
    let glassN=${delta?"ee_authored_valid_specular_normal(hit.attributes.geometric.xyz,gi_hit_ray_outgoing(hit),glassNSource)":"glassNSource"};
    // KHR clearcoat is a distinct lobe over the already supported thin BSDF.
    // This is the standard neutral-tint 1.5 interface, not arbitrary Native
    // OpenPBR coating or an authored solid/dispersion/zero-rough delta layer.
    let coatRough=${scalar("coatRoughness","0.0")};
    let coatTS=${vector("coatNormalTS","vec3f(0.0,0.0,1.0)")};
    let coatRaw=basis*coatTS;
    let coatL2=dot(coatRaw,coatRaw);
    let coatMapped=${scalar("coatNormalTSValidity","1.0")}>0.5;
    let coatN=select(baseNormal,coatRaw*inverseSqrt(max(coatL2,1.0e-30)),coatMapped);
    let coatAdmitted=coat==0.0||(standardThinCoat&&!${delta?"true":"false"}&&!${height?"true":"false"}&&thicknessIntent==0.0&&
      ${scalar("coatIor","1.5")}==1.5&&${scalar("coatDarkening","0.0")}==0.0&&all(${vector("coatTint","vec3f(1.0)") }==vec3f(1.0))&&
      coatRough>0.0&&coatRough<=1.0&&
      (!coatMapped||(coatL2>1.0e-20&&coatL2<1.0e20))&&gi_secondary_finite3(coatN)&&dot(coatN,coatN)>0.999&&
      gi_hit_ray_context_valid(hit)&&dot(coatN,gi_hit_ray_outgoing(hit))>0.0&&dot(glassN,gi_hit_ray_outgoing(hit))>0.0);
    if(!((hit.identity.w & ${GPU_INSTANCE_FLAGS.Transparent}u)!=0u&&metallic==0.0&&coatAdmitted&&aniso==0.0&&all(f82==vec3f(1.0))&&
          glassAlpha==1.0&&dispersion==0.0&&publishedT>0.0&&publishedT<=1.0&&glassT>=0.0&&glassT<=1.0&&
          glassIor>=1.0&&glassIor<=3.402823466e38&&publishedIor>=1.0&&publishedIor<=3.402823466e38&&
          thicknessIntent>=0.0&&thicknessIntent<=3.402823466e38&&authoredRough>=0.0&&authoredRough<=1.0&&glassRough>=0.0&&glassRough<=1.0&&eon==0.0&&
          (thin||publishedIor==glassIor)&&ior==glassIor&&${scalar("specularWeight","1.0")}==1.0&&all(${vector("specularColor","vec3f(1.0)")}==vec3f(1.0))&&
          ${delta?`${scalar(AUTHORED_DELTA_GLASS_OUTPUT,"0.0")}==1.0&&glassT==1.0&&glassRough==0.0`:"true"})||
      !gi_secondary_finite3(sigma)||any(sigma<vec3f(0.0))||!gi_secondary_finite3(glassN)||
      dot(glassN,glassN)<0.999||!gi_secondary_finite3(color)||any(color<vec3f(0.0))){return unknown;}
    var extension:GiSecondaryMaterial;
    extension.diffuse=vec4f(color,glassT);
    extension.specular=vec4f(sigma,glassIor);
    extension.normal=vec4f(thicknessIntent,dispersion,f32(thin),0.0);
    var coatedLe=le;
    if coat>0.0 {
      extension.glossy=vec4f(coatN,coat);
      extension.emission.w=coatRough;
      let oneMinusCos=1.0-clamp(dot(coatN,gi_hit_ray_outgoing(hit)),0.0,1.0);
      let f=0.04+0.96*oneMinusCos*oneMinusCos*oneMinusCos*oneMinusCos*oneMinusCos;
      coatedLe*=1.0-coat*f;
    }
    gi_secondary_extension=extension;
    return GiSecondaryMaterial(vec4f(color*(1.0-glassT),0.0),vec4f(f0,1.0),vec4f(glassN,glassRough),
      vec4f(glassN,bitcast<f32>(${delta?"7u":"6u"})),vec4f(coatedLe,ao),vec4f(1.0));
  `;
}
