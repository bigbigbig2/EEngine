import type { NativeMaterialProgram } from "./native_material.js";
import { AUTHORED_HEIGHT_BUMP_WGSL,AUTHORED_SPECULAR_NORMAL_WGSL } from "../authored_height_bump.js";

export const SOURCE_INDEPENDENT_HEIGHT_FIELDS = ["_eeClosureDiffuseHeight", "_eeClosureGlossyHeight"] as const;
export function sourceIndependentHasHeight(program: NativeMaterialProgram): boolean {
  return SOURCE_INDEPENDENT_HEIGHT_FIELDS.some(k=>program.outputs[k]!==undefined);
}
/** Exactly the source variant whose fragment material evaluation reads the
 * winning instance's affine transform for object-distance bump displacement. */
export function sourceIndependentNeedsInstanceScale(program: NativeMaterialProgram): boolean {
  return program.outputs._eeClosureDistribution!==undefined &&
    program.outputs._eeClosureObjectDisplacement!==undefined &&
    sourceIndependentHasHeight(program);
}
export function sourceIndependentNormalWgsl(program: NativeMaterialProgram): string {
  return (sourceIndependentHasHeight(program)?AUTHORED_HEIGHT_BUMP_WGSL:"")+(program.outputs._eeClosureDistribution!==undefined?AUTHORED_SPECULAR_NORMAL_WGSL:"");
}

/** Source-qualified weighted lobes override only their private material route.
 * Position differentials must come from the real raster/visibility winner.
 * Their two independent normal results are never substituted by a baked
 * normal or by the other lobe's normal. */
export function sourceIndependentMaterialWgsl(program: NativeMaterialProgram,geometryNormal:string,outgoing:string,objectDisplacementScale:string): string {
  if (program.outputs._eeClosureDistribution === undefined) return "";
  const value=(k:string):string=>{
    const id=program.outputs[k]?.[0];
    if(id===undefined)throw new Error("Missing source closure output "+k);
    return "values["+id+"u]";
  };
  const vector=(k:string):string=>{
    const ids=program.outputs[k];
    if(ids?.length!==3)throw new Error("Missing source closure vector "+k);
    return "vec3f("+ids.map(i=>"values["+i+"u]").join(",")+")";
  };
  const objectDisplacement=sourceIndependentNeedsInstanceScale(program);
  const sameHeight=(["Height","Strength","Distance"] as const).every(key=>{
    const a=program.outputs[`_eeClosureDiffuse${key}`],b=program.outputs[`_eeClosureGlossy${key}`];
    return a?.length===b?.length && (a===undefined || a.every((id,i)=>id===b![i]));
  });
  const normal=(lobe:"Diffuse"|"Glossy"):string=>{
    const h="_eeClosure"+lobe+"Height";
    if(program.outputs[h]===undefined)return "normal";
    const heights=vector(h);
    return "ee_authored_height_normal(normal, source_pos_dx, source_pos_dy, "+heights+", "+
      value("_eeClosure"+lobe+"Strength")+", "+value("_eeClosure"+lobe+"Distance")+(objectDisplacement?" * ("+objectDisplacementScale+"), 0.1)":", 1.0)");
  };
  return /* wgsl */ `
  material.independentKind=u32(${value("_eeClosureDistribution")});
  material.diffuse=${vector("_eeClosureDiffuse")};
  material.specularF0=${vector("_eeClosureGlossy")};
  material.roughness=${value("_eeClosureRoughness")};
  material.occlusion=1.0;
  material.emissive=vec3f(0.0);
  material.translucencyWeight=0.0;
  material.coatFactor=0.0;
  material.diffuseRoughness=0.0;
  material.thinFilmWeight=0.0;
  material.fuzzWeight=0.0;
  material.anisotropyStrength=0.0;
  mapped_normal=${normal("Diffuse")};
  material.independentGlossyNormal=ee_authored_valid_specular_normal(${geometryNormal},${outgoing},${sameHeight?"mapped_normal":normal("Glossy")});
`;
}
