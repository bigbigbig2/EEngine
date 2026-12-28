import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
import type {NativeMaterialProgram} from "../native/native_material.js";
import {GI_SCENE_RAY_WGSL} from "./gi_scene_query.js";
import {GI_SOURCE_HEIGHT_PACKED_READ_WGSL} from "./gi_source_height_context.js";
import {AUTHORED_HEIGHT_BUMP_WGSL,AUTHORED_SPECULAR_NORMAL_WGSL} from "../authored_height_bump.js";
import {GI_SCENE_MATERIAL_WGSL,GI_SECONDARY_MATERIAL_WGSL,GI_SCENE_MATERIAL_WORKGROUP,GI_MATERIAL_UNRESOLVED_REASON,giSceneMaterialWgsl} from "./gi_scene_material.js";

/** Private, exact, bounded Native graph linkage. No expression interpretation
 * or material model substitution. Unsafe source shape retains ordinary routes.
 * Only actual generated graph modules from the same resource layout may link.
 */
const COMMON=[GI_SCENE_RAY_WGSL,GI_SCENE_MATERIAL_WGSL,GI_SECONDARY_MATERIAL_WGSL];
// These independently generated snippets are pure functions of their
// arguments and shared GiSceneHit type. No per-graph constant, sampler,
// texture/private point-feedback state, or namespaced declaration dependency.
const OPTIONAL_PURE=[GI_SOURCE_HEIGHT_PACKED_READ_WGSL,AUTHORED_HEIGHT_BUMP_WGSL,AUTHORED_SPECULAR_NORMAL_WGSL];
type Token={text:string;at:number};
function commentsRemoved(source:string):string|null{
 let result="";
 for(let i=0;i<source.length;){
   if(source.startsWith("//",i)){const n=source.indexOf("\n",i+2);if(n<0)break;result+="\n";i=n+1;continue;}
   if(source.startsWith("/*",i)){
     let balance=1;i+=2;
     while(i<source.length&&balance){if(source.startsWith("/*",i)){balance++;i+=2;}else if(source.startsWith("*/",i)){balance--;i+=2;}else i++;}
     if(balance)return null;result+=" ";continue;
   }
   result+=source[i++]!;
 }
 return result;
}
function tokens(source:string):Token[]{
 const pattern=/0[xX][0-9A-Fa-f]*(?:\.[0-9A-Fa-f]*)?(?:[pP][+-]?\d+)?[fhiu]?|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?[fhiu]?|\.\d+(?:[eE][+-]?\d+)?[fh]?|[A-Za-z_][A-Za-z0-9_]*|[^\s]/g;
 return [...source.matchAll(pattern)].map(m=>({text:m[0],at:m.index!}));
}
const identifier=/^[A-Za-z_][A-Za-z0-9_]*$/;
function globals(ts:Token[]):Set<string>|null{
 let depth=0;const names=new Set<string>();
 for(let i=0;i<ts.length;i++){
   const t=ts[i]!.text;
   if(t==="{"){depth++;continue;}if(t==="}"){if(--depth<0)return null;continue;}
   if(depth!==0||!["fn","struct","alias","const","override","var"].includes(t))continue;
   let n=i+1;
   if(t==="var"&&ts[n]?.text==="<"){let a=1;n++;while(n<ts.length&&a){const x=ts[n++]!.text;if(x==="<")a++;if(x===">")a--;}if(a)return null;}
   const name=ts[n]?.text;if(!name||!identifier.test(name)||names.has(name))return null;
   names.add(name);
 }
 return depth===0?names:null;
}
type Resource={kind:string;type:string;name:string;declaration:string};
const normalized=(x:string)=>x.replace(/\s+/g,"");
export function giLinkedSecondaryMaterialWgsl(programs:readonly NativeMaterialProgram[]):string|null{return giLinkedMaterialWgsl(programs,false);}
export function giLinkedCoverageMaterialWgsl(programs:readonly NativeMaterialProgram[]):string|null{return giLinkedMaterialWgsl(programs,true);}
function giLinkedMaterialWgsl(programs:readonly NativeMaterialProgram[],coverage:boolean):string|null{
 if(programs.length!==2)return null; // optional cold PSO bound; all others use original exact kernels
 const commonChunks=coverage?COMMON.slice(0,2):COMMON;
 const resources=new Map<string,Resource>();
 const variants:string[]=[];const pure=new Set<string>();
 for(let i=0;i<programs.length;i++){
   let text=giSceneMaterialWgsl(programs[i]!,coverage,!coverage);
   for(const common of commonChunks){if(!text.includes(common)||text.indexOf(common)!==text.lastIndexOf(common))return null;text=text.replace(common,"");}
   for(const snippet of OPTIONAL_PURE){if(!text.includes(snippet))continue;if(text.indexOf(snippet)!==text.lastIndexOf(snippet))return null;pure.add(snippet);text=text.replace(snippet,"");}
   const clean=commentsRemoved(text);if(clean===null)return null;text=clean;
   if(text.length>36000||/\b(?:enable|requires|diagnostic)\s+[A-Za-z_]/.test(text))return null;
   const main=/@compute\s*@workgroup_size\(\s*32\s*\)\s*fn\s+gi_evaluate_material\s*\(\s*@builtin\(global_invocation_id\)\s*id\s*:\s*vec3u\s*\)/;
   if(!main.test(text))return null;
   text=text.replace(main,"fn gi_evaluate_material(id:vec3u)");
   if(/@(compute|vertex|fragment)\b/.test(text))return null;
   const aliases=new Map<string,string>();const bindings=new Set<string>();let okay=true;
   text=text.replace(/@group\(\s*(\d+)\s*\)\s*@binding\(\s*(\d+)\s*\)\s*var(\s*<[^;]+?>)?\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^;]+);/g,
      (_all,g:string,b:string,qualifier:string|undefined,name:string,type:string)=>{
        const key=g+"/"+b,kind=normalized(qualifier??""),typ=normalized(type);
        if(bindings.has(key)||aliases.has(name)){okay=false;return "";}
        bindings.add(key);
        // Shared resources must have identical declaration type. Only
        // independent builtin resource types enter this linker; custom
        // route-specific buffer structs retain the exact original pipeline.
        if(g!=="0"&&!/^(?:texture_[A-Za-z0-9_]+(?:<[^>]+>)?|sampler(?:_comparison)?|array<(?:atomic<)?(?:u32|i32|f32|vec[234][fiu])>?>)$/.test(typ)){okay=false;return "";}
        const old=resources.get(key);
        const canonical=old?.name??(g==="0"?name:"ee_link_binding_"+g+"_"+b);
        if(old&&(old.kind!==kind||old.type!==typ||(g==="0"&&old.name!==name)))okay=false;
        if(!old){if(i!==0)okay=false;else resources.set(key,{kind,type:typ,name:canonical,declaration:"@group("+g+") @binding("+b+") var"+kind+" "+canonical+":"+typ+";"});}
        aliases.set(name,canonical);return "";
      });
   if(!okay||bindings.size!==resources.size||/@(?:group|binding)\s*\(/.test(text))return null;
   const ts=tokens(text),names=globals(ts);if(!names||!names.has("gi_evaluate_material"))return null;
   for(const name of names){if(aliases.has(name))return null;aliases.set(name,"ee_link_"+i+"_"+name);}
   // A global name must not also be a structure member accessed with '.';
   // refuse ambiguity rather than lexically changing a field's meaning.
   if(ts.some((t,j)=>aliases.has(t.text)&&ts[j-1]?.text==="."))return null;
   let result="",at=0;
   for(const t of ts){result+=text.slice(at,t.at)+(aliases.get(t.text)??t.text);at=t.at+t.text.length;}
   variants.push(result+text.slice(at));
 }
 const code=commonChunks.join("\n")+[...pure].join("\n")+[...resources.values()].map(r=>r.declaration).join("\n")+variants.join("\n");
 if(code.length>68000)return null; // resource/compile complexity only, no loss of material support
 // Group bases are two disjoint banks: original slot constant word offset
 // followed by local exact shader variant. Existing classifier/queue keeps
 // one actual lane per physical source group; no repeated per-graph scan.
 const cases=variants.map((_,i)=>"case "+i+"u:{ee_link_"+i+"_gi_evaluate_material(id); }").join("\n");
 return code+/* wgsl */ `
@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_evaluate_material(@builtin(global_invocation_id) id:vec3u){
 var index=id.x;
 if gi_route.z!=0u{
   if index>=min(gi_route.y,min(arrayLength(&gi_hits),arrayLength(&gi_materials))){return;}
   if gi_hits[index].identity.x!=1u ${coverage?`||(gi_hits[index].identity.w&${GPU_INSTANCE_FLAGS.AlphaTested}u)==0u||gi_hits[index].attributes.geometric.w==0.0`:""} {ee_link_0_gi_evaluate_material(id);return;}
 }else{
   if id.x>=min(gi_route.y,gi_counts[gi_route.x*2u]){return;}
   index=gi_queue[gi_counts[gi_route.x*2u+1u]+id.x];
 }
 if index>=arrayLength(&gi_hits)||index>=arrayLength(&gi_materials)${coverage?"":"||index>=arrayLength(&gi_secondary_materials)"}{return;}
 let slot=gi_hits[index].identity.z;
 if slot>=gi_route.w||gi_route.w+slot>=arrayLength(&gi_base){
   ${coverage?`if gi_route.z==2u&&gi_route.x!=0u{return;}
   gi_materials[index].emission.w=-${GI_MATERIAL_UNRESOLVED_REASON.missingSlot}.0;`:`if gi_route.z==2u&&gi_route.x!=0u{return;}
   gi_secondary_materials[index].energy.w=0.0;
   gi_materials[index].diffuse=vec4f(0.0,0.0,0.0,-${GI_MATERIAL_UNRESOLVED_REASON.missingSlot}.0);`}return;
 }
 let member_id=gi_base[gi_route.w+slot];
 switch member_id {
 ${cases}
 default:{ee_link_0_gi_evaluate_material(id);}
 }
}
`;
}
