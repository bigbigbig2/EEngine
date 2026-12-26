import { AUTHORED_DELTA_GLASS_OUTPUT, AUTHORED_HEIGHT_OUTPUTS } from "../../material/InternalAuthoredHeightMaterial.js";
import { AUTHORED_SKY_INPUT } from "../../material/InternalAuthoredDirectionalSky.js";
import {
  createNativeCoverageBindings,
  createNativeMaterialBindings,
  nativeMaterialCoverageProgram,
  type NativeMaterialBindings,
  type NativeMaterialBindingSource,
} from "../../gpu/NativeMaterialBindings.js";
import { appearanceFieldEquals, selectAppearanceProductProgram, type CompiledAppearanceGraph } from "../../material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../shaders/native/native_material.js";
import { GI_HIT_INPUTS } from "../../shaders/gi/gi_hit_material.js";

export function giUnsupportedHitInputs(graph: CompiledAppearanceGraph): string[] {
  const unsupported: string[] = [];
  const local=graph.inputs.some(i=>i.name==="_eeSourceObjectPosition");
  // The private source center payload reuses only the unconsumed UV1 lanes.
  if(local&&graph.inputs.some(i=>i.name==="uv1"))unsupported.push("geometry:sourceObjectPosition+uv1");
  for (const input of graph.inputs) {
    if (input.domain === "dynamic") continue;
    // This private input lowers exclusively to the real ray/face geometry and immutable
    // source coefficients. Unbound pseudo-inputs are rejected by the graph compiler.
    if (input.name === AUTHORED_SKY_INPUT && graph.authoredSky && input.domain === "geometry" && input.width === 3) continue;
    const supported =
      (input.domain === "surface" || input.domain === "geometry") &&
      GI_HIT_INPUTS.some((name) => name === input.name) &&
      (input.name!=="_eeSourceObjectPosition"||input.domain==="geometry"&&input.width===3);
    if (!supported) {
      const tag = `${input.domain}:${input.name}`;
      if (!unsupported.includes(tag)) {
        unsupported.push(tag);
      }
    }
  }
  return unsupported;
}

function supportsHitInputs(graph: CompiledAppearanceGraph): boolean {
  return giUnsupportedHitInputs(graph).length === 0;
}

/** Only the authenticated exact source emitter with no other physical closure.
 * Check the complete graph BEFORE selecting the world shading roots. */
export function giIsTerminalAuthoredSky(graph: CompiledAppearanceGraph): boolean {
  if (!graph.authoredSky) return false;
  const roots = graph.outputs;
  const emission = roots.emissive;
  if (emission?.length !== 3 || !emission.every((id,channel) => {
    const n=graph.instructions[id];
    return n?.kind === "input" && n.input === AUTHORED_SKY_INPUT && n.channel === channel;
  })) return false;
  const zero = (name:string,width:number,optional=false) => {
    const refs=roots[name];
    return refs === undefined ? optional : refs.length===width && refs.every(id => {
      const n=graph.instructions[id]; return n?.kind==="constant" && !n.dataConstant && n.value===0;
    });
  };
  // Deliberately reject additional output families: their absence from the
  // projected hit program is not evidence that their physical response is zero.
  const allowed=new Set(["baseColor","alpha","metallic","roughness","occlusion","emissive","normalTS","normalTSValidity","ior","specularWeight","specularColor","coatWeight","coatRoughness","coatNormalTS","coatIor","coatDarkening","coatTint"]);
  return Object.keys(roots).every(name=>allowed.has(name)) && zero("baseColor",3) && zero("metallic",1) && zero("specularWeight",1) && zero("coatWeight",1,true);
}

export type GiResolvedHitMaterialBindings =
  | {
      readonly ok: true;
      readonly material: NativeMaterialBindings;
      readonly coverage: NativeMaterialBindings | null;
    }
  | {
      readonly ok: false;
      readonly reason: "unsupportedInput";
      readonly unsupportedInputs: readonly string[];
    };

export function giResolveHitMaterialBindings(
  source: Omit<NativeMaterialBindingSource, "program" | "alphaMaxLod" | "visibility" | "sharedTextureAbi" | "physicalProfile">,
  masked: boolean,
  secondaryExact = false,
  secondaryUnlit = false,
  secondaryParameter?: (name:string,channel:number)=>number|undefined,
  secondaryDielectric=false
): GiResolvedHitMaterialBindings {
  const baseNames = ["baseColor", "metallic", "emissive", "normalTS", "normalTSValidity"];
  const specNames = [...baseNames, "roughness", "ior", "specularWeight", "specularColor", "coatWeight", "coatRoughness", "coatIor", "coatDarkening", "coatTint"];
  const pickRoots = (names: readonly string[]) =>
    Object.fromEntries(
      names.flatMap((name) => {
        const output = source.graph.outputs[name];
        return output === undefined ? [] : [[name, output]];
      })
    );
  const independent = source.graph.outputs._eeClosureDistribution !== undefined;
  const independentRoots = ["_eeClosureDiffuse","_eeClosureGlossy","_eeClosureRoughness","_eeClosureDistribution",
    "_eeClosureDiffuseHeight","_eeClosureDiffuseStrength","_eeClosureDiffuseDistance",
    "_eeClosureGlossyHeight","_eeClosureGlossyStrength","_eeClosureGlossyDistance","_eeClosureObjectDisplacement"];
  // The optional exact secondary evaluator needs the actual lobe fields and
  // all support/neutrality gates. Unknown output families cannot silently
  // fall out of its projection. The legacy profile remains unchanged.
  const secondaryNames=[...specNames,"occlusion","diffuseRoughness","f82Tint",
    "coatNormalTS","coatNormalTSValidity","thinFilmWeight","thinFilmThicknessNm","thinFilmIor",
    "fuzzWeight","fuzzRoughness","fuzzColor","anisotropyStrength","anisotropyRotation",
    "translucencyColor","translucencyWeight","subsurfacePower","subsurfaceThickness","transmission"];
  // Inactive extra closure subfields are not optical work. Retain each
  // actual weight/neutrality gate; positive unsupported lobe stays unknown
  // without sampling irrelevant coat/fuzz/film subfields.
  // Freeze feature admission against actual immutable publication parameters.
  // Any value edit that changes this exact evaluator changes query revision.
  const frozenParameter=secondaryParameter??(()=>undefined); // absent callback means actual program defaults
  const secondaryCoat=secondaryExact&&!appearanceFieldEquals(source.graph,"coatWeight",[0],frozenParameter);
  const secondaryAniso=secondaryExact&&!appearanceFieldEquals(source.graph,"anisotropyStrength",[0],frozenParameter);
  const secondaryF82=secondaryExact&&!appearanceFieldEquals(source.graph,"f82Tint",[1,1,1],frozenParameter);
  const secondaryExtended=secondaryCoat||secondaryAniso||secondaryF82||secondaryDielectric;
  const secondaryRoots=[...baseNames,"roughness","ior","specularWeight","specularColor",
    "occlusion","diffuseRoughness","f82Tint","coatWeight","thinFilmWeight",
    "fuzzWeight","anisotropyStrength","translucencyWeight","transmission",
    ...(secondaryCoat?["coatRoughness","coatNormalTS","coatNormalTSValidity","coatIor","coatDarkening","coatTint"]:[]),
    ...(secondaryAniso?["anisotropyRotation"]:[]),
    ...(secondaryDielectric?["alpha",AUTHORED_DELTA_GLASS_OUTPUT,...AUTHORED_HEIGHT_OUTPUTS]:[])];
  const terminal=giIsTerminalAuthoredSky(source.graph);
  if(secondaryExact&&!independent&&!terminal&&!secondaryUnlit){
    const known=new Set([...secondaryNames,"alpha",...(secondaryDielectric?[AUTHORED_DELTA_GLASS_OUTPUT,...AUTHORED_HEIGHT_OUTPUTS]:[])]);
    const unsupported=Object.keys(source.graph.outputs).filter(n=>!known.has(n));
    if(unsupported.length)return {ok:false,reason:"unsupportedInput",unsupportedInputs:unsupported.map(n=>"secondaryOutput:"+n)};
  }
  const specGraph = selectAppearanceProductProgram(source.graph,
    pickRoots(secondaryExact&&secondaryUnlit?["baseColor"]:independent ? independentRoots : secondaryExact&&!terminal ? secondaryRoots : specNames));
  // Never substitute a legacy normal for an authenticated source closure.
  // Height variants require an actual frozen source footprint at evaluation.
  const graph = secondaryExact || independent || supportsHitInputs(specGraph)
    ? specGraph
    : selectAppearanceProductProgram(source.graph, pickRoots(baseNames));
  const coverageGraph = masked ? nativeMaterialCoverageProgram(source.graph) : null;
  const badShading = giUnsupportedHitInputs(graph);
  const badCoverage = coverageGraph !== null ? giUnsupportedHitInputs(coverageGraph) : [];
  if (badShading.length > 0 || badCoverage.length > 0) {
    const combined = [...new Set([...badShading, ...badCoverage])];
    return {
      ok: false,
      reason: "unsupportedInput",
      unsupportedInputs: combined,
    };
  }
  const pointHeight=secondaryExact&&(graph.outputs._eeAuthoredHeight!==undefined||graph.outputs._eeClosureDiffuseHeight!==undefined||graph.outputs._eeClosureGlossyHeight!==undefined);
  const lowered = lowerNativeMaterial(graph,pointHeight);
  if(secondaryExact&&!lowered.outputs._eeAuthoredHeight&&!lowered.outputs._eeClosureDiffuseHeight&&!lowered.outputs._eeClosureGlossyHeight) {
    const unsupported=lowered.inputs.filter((input,i)=>
      (input.name==="vertexColor"||input.name==="_eeSourceObjectPosition")&&(lowered.inputPointCounts[i]??1)>1);
    if(unsupported.length)return {ok:false,reason:"unsupportedInput",unsupportedInputs:unsupported.map(i=>"secondaryFootprint:"+i.name)};
  }
  // Binding validates the exact canonical unbound graph identity, including
  // its evaluator and resource routes. Terminal Le is a hit-consumer
  // specialization, not a different material evaluator or binding graph.
  const bound = createNativeMaterialBindings({ ...source, graph, program: lowered });
  const material = terminal && lowered.outputs.emissive
    ? Object.freeze({
        ...bound,
        program: Object.freeze({
          ...bound.program,
          key: `${bound.program.key}/terminal-authored-sky`,
          terminalAuthoredSky: true,
        }),
      })
    : secondaryExact&&secondaryUnlit&&lowered.outputs.baseColor ? Object.freeze({
        ...bound,program:Object.freeze({...bound.program,key:`${bound.program.key}/secondary-terminal-unlit`,secondaryTerminalUnlit:true})
      })
    : secondaryDielectric&&!independent ? Object.freeze({
        ...bound,program:Object.freeze({...bound.program,key:`${bound.program.key}/secondary-dielectric`,secondaryExtended:true,secondaryDielectric:true})
      })
    : secondaryExtended&&!independent ? Object.freeze({
        ...bound,program:Object.freeze({...bound.program,key:`${bound.program.key}/secondary-extended`,secondaryExtended:true})
      }) : bound;
  return {
    ok: true,
    material,
    coverage: coverageGraph === null ? null : createNativeCoverageBindings({
      ...source,
      program: lowerNativeMaterial(source.graph),
    }),
  };
}

export function giHitMaterialBindings(
  source: Omit<NativeMaterialBindingSource, "program" | "alphaMaxLod" | "visibility" | "sharedTextureAbi" | "physicalProfile">,
  masked: boolean
) {
  const resolved = giResolveHitMaterialBindings(source, masked);
  return resolved.ok ? { material: resolved.material, coverage: resolved.coverage } : null;
}
