import { APPEARANCE_FINITE_RANGE, snapshotAppearanceTexture, type AppearanceGraph, type AppearanceNode } from "./AppearanceGraph.js";
import { AppearanceMaterialDefinition } from "./AppearanceMaterialDefinition.js";
import type { StandardMaterial } from "./StandardMaterial.js";
import type { Texture } from "../texture/Texture.js";

export const AUTHORED_HEIGHT_OUTPUT = "_eeAuthoredHeight";
export const AUTHORED_HEIGHT_STRENGTH = "_eeAuthoredHeightStrength";
export const AUTHORED_HEIGHT_DISTANCE = "_eeAuthoredHeightDistance";
export const AUTHORED_HEIGHT_OUTPUTS = [AUTHORED_HEIGHT_OUTPUT, AUTHORED_HEIGHT_STRENGTH, AUTHORED_HEIGHT_DISTANCE] as const;
export type AuthoredHeightPlanes = readonly [Texture,Texture,Texture];
interface AuthoredHeightSource { readonly textures:AuthoredHeightPlanes; readonly strength:number; readonly distance:number; }
export const AUTHORED_DELTA_GLASS_OUTPUT = "_eeAuthoredDeltaGlass";
const deltaGlass = new WeakSet<AppearanceMaterialDefinition>();
/** A certified authored zero-width dielectric closure, never inferred from material name. */
export function configureAuthoredDeltaGlass(material: StandardMaterial):void {
  if(material.is_unlit || material.roughness_factor!==0 || material.transmission_factor!==1) throw new RangeError("Unqualified authored delta Glass");
  const definition=material.appearance_definition??new AppearanceMaterialDefinition(null,[]);
  deltaGlass.add(definition);material.appearance_definition=definition;
}
/** True source binding used by both Native material and actual optical volume publication. */
export function hasAuthoredDeltaGlass(definition:AppearanceMaterialDefinition|undefined):boolean{return definition!==undefined&&deltaGlass.has(definition);}
export function appendAuthoredDeltaGlassSource(graph:AppearanceGraph,definition:AppearanceMaterialDefinition|undefined):AppearanceGraph {
  if(!definition || !deltaGlass.has(definition)) return graph;
  if(graph.outputs[AUTHORED_DELTA_GLASS_OUTPUT]!==undefined) throw new RangeError("Duplicate authored delta Glass");
  return Object.freeze({nodes:Object.freeze([...graph.nodes,Object.freeze({kind:"constant" as const,width:1 as const,value:Object.freeze([1])})]),
    outputs:Object.freeze({...graph.outputs,[AUTHORED_DELTA_GLASS_OUTPUT]:graph.nodes.length})});
}
const bound = new WeakMap<AppearanceMaterialDefinition,AuthoredHeightSource>();
/** Actual authenticated source height binding, not an inferred normal map. */
export function hasAuthoredGlassHeight(definition:AppearanceMaterialDefinition|undefined):boolean {
  return definition!==undefined&&bound.has(definition);
}

/** Private source binding. Only the currently authenticated UV0/filter-width-1
 * source is admitted. Three authenticated schema6 R8 source-channel planes
 * retain original RGB8 height input independently, without BC or luminance quantization;
 * the legacy normal map may still serve explicitly unresolved ray consumers.
 */
export function configureAuthoredHeightMaterial(material:StandardMaterial, textures:AuthoredHeightPlanes,
    strength:number, distance:number, filterWidth:number):void {
  if (!Number.isFinite(Math.fround(strength)) || strength<0 ||
      !Number.isFinite(Math.fround(distance)) || distance<0 || filterWidth!==1 ||
      material.is_unlit || material.transmission_factor<=0 || !Array.isArray(textures) || textures.length!==3 ||
      new Set(textures).size!==3 || textures.some(t=>!t.image_source ||
        t.image_source.directory.schemaVersion!==6 ||
        !t.image_source.directory.planes.some(p=>p.semantic==="exact-r"&&p.target==="r8")) ||
      bound.has(material.appearance_definition!)) throw new RangeError("Unqualified authored Glass height source");
  const old=material.appearance_definition;
  const definition=new AppearanceMaterialDefinition(old?.graph??null,old?.products??[]);
  bound.set(definition,Object.freeze({textures:Object.freeze([...textures]) as AuthoredHeightPlanes,strength:Math.fround(strength),distance:Math.fround(distance)}));
  material.appearance_definition=definition;
}

/** Append source fields to the actual Standard/custom graph *after* its mutable
 * scalar and texture state has been lowered. No public graph API is added.
 */
export function appendAuthoredHeightSource(graph:AppearanceGraph, definition:AppearanceMaterialDefinition|undefined):AppearanceGraph {
  const profile=definition===undefined?undefined:bound.get(definition);
  if(!profile)return graph;
  if(AUTHORED_HEIGHT_OUTPUTS.some(k=>graph.outputs[k]!==undefined)) throw new RangeError("Duplicate authored height output");
  const nodes:AppearanceNode[]=[...graph.nodes];
  const add=(node:AppearanceNode):number=>{nodes.push(Object.freeze(node));return nodes.length-1;};
  let uv=nodes.findIndex(n=>n.kind==="input"&&n.name==="uv0"&&n.width===2&&n.domain==="surface");
  if(uv<0)uv=add({kind:"input",name:"uv0",width:2,domain:"surface",coordinateDomain:"uv0",range:APPEARANCE_FINITE_RANGE});
  const planes=profile.textures.map(texture=>add({kind:"texture",width:4,uv,binding:snapshotAppearanceTexture(texture,"linear-alpha",[0,0],[1,1],0,{low:0,high:1},[0,0,0,0])}));
  const scalar=(value:number)=>add({kind:"constant",width:1,value:Object.freeze([value])});
  const mul=(a:number,b:number)=>add({kind:"operation",width:1,op:"multiply",args:Object.freeze([a,b])});
  const sum=(a:number,b:number)=>add({kind:"operation",width:1,op:"add",args:Object.freeze([a,b])});
  // Source color socket reduction is scene-linear Rec.709 luminance, no sRGB transfer.
  const terms=[.21263912320137024,.7151691913604736,.07219276577234268].map((w,i)=>mul(add({kind:"swizzle",width:1,source:planes[i]!,channels:Object.freeze([3])}),scalar(w)));
  const height=sum(sum(terms[0]!,terms[1]!),terms[2]!);
  const strength=scalar(profile.strength),distance=scalar(profile.distance);
  return Object.freeze({nodes:Object.freeze(nodes),outputs:Object.freeze({...graph.outputs,
    [AUTHORED_HEIGHT_OUTPUT]:height,
    [AUTHORED_HEIGHT_STRENGTH]:strength,
    [AUTHORED_HEIGHT_DISTANCE]:distance})});
}
