/** Untimed diagnostic specialization of the exact current primary shader.
 * Reuse the actual generated producer/consumer logic. Only test storage is
 * written: no receiver state, address hint, scene life, or outgoing result
 * can be changed by this diagnostic. A missing replacement fails closed. */
import {giSecondaryWorldCardWgsl} from "../../.test-dist/shaders/gi/gi_secondary_world_card.js";
export const WIDE_REJECTION_REASONS=[
 "issued","pathBounds","invalidOrigin","receiverIneligible","receiverBroad","invalidGrid","invalidRay","invalidSpawn","gridUnknown","gridClear","gridOccupied","sameSource","uniqueGeometryHint",
 "representativePlaneOrSingular","parallel","planeOutsideInterval","levelWrongOwner","levelSingular","levelNoAddress","levelCollidedAddress","levelStaleRow","levelDifferentPlane","levelInvalidRadius","levelFootprintOutside","levelMaterialFootprint","representativeFound",
 "noRepresentative","floorSpawn","remainingRiskOrLife","fieldHeader","fieldSourceContract","fieldDirectMissing","fieldIndirectMissing","fieldMoments","fieldSingular","fieldValid","moonUnsupported","responseInvalid","outgoingInvalid","resultInvalid","widePositive"
];
export function wideRejectionDiagnosticWgsl(){
 let code=giSecondaryWorldCardWgsl(true,false,false,true);
 const id=name=>{const n=WIDE_REJECTION_REASONS.indexOf(name);if(n<0)throw Error("diagnostic reason "+name);return n;};
 const bump=name=>`rejection_bump(${id(name)}u);`;
 function replace(s,a,b){if(s.split(a).length!==2)throw Error("current production diagnostic mismatch: "+a.slice(0,100));return s.replace(a,b);}
 function branch(s,a,k,ret="return out;"){return replace(s,a,a.replace(ret,bump(k)+ret));}
 function section(start,end,edit){
   const a=code.indexOf(start),b=code.indexOf(end,a+start.length);
   if(a<0||b<0)throw Error("current production diagnostic section "+start);
   code=code.slice(0,a)+edit(code.slice(a,b))+code.slice(b);
 }
 section("fn gi_current_addressed_card(","fn gi_current_coarse_field_mode(",s=>{
   s=branch(s,"if h==0u||lease==0u||fieldRows[h+2u]!=lease||slot>=GI_ATLAS_SLOTS{return out;}","fieldHeader");
   s=branch(s,"fieldRows[b+47u]!=1u{return out;}","fieldSourceContract");
   s=branch(s,"if !D.valid{return out;}","fieldDirectMissing");
   s=branch(s,"if !internalWorld&&(!validI||depth<2u){return out;}","fieldIndirectMissing");
   s=branch(s,"!(variance>=0.0&&variance<3.402823466e38){return GiCurrentLightingField();}","fieldMoments","return GiCurrentLightingField();");
   s=branch(s,"if C.ready||C.pending{return GiCurrentLightingField();}","fieldSingular","return GiCurrentLightingField();");
   return replace(s,"out.valid=true;return out;",bump("fieldValid")+"out.valid=true;return out;");
 });
 section("fn card_outgoing(","struct CoveredWorldHit",s=>{
   s=branch(s,"any(atmosphere_moon_direct_irradiance(p,mediumEnv,mediumTrans,mediumSampler)>vec3f(0)){return vec4f(0);}","moonUnsupported","return vec4f(0);");
   return replace(s,"return select(vec4f(0),vec4f(q.rgb,f32(min(8u,1u+I.propagation))),q.valid);","if !q.valid{"+bump("responseInvalid")+"}return select(vec4f(0),vec4f(q.rgb,f32(min(8u,1u+I.propagation))),q.valid);");
 });
 section("fn find_address(","fn solve(",s=>{
   s=branch(s,"if !gi_field_unit(plane.xyz)||gi_wcg_word(candidate.cell+14u)!=0u{return out;}","representativePlaneOrSingular");
   s=branch(s,"if abs(nd)<=1e-6{return out;}","parallel");
   s=branch(s,"if !(t>=candidate.tEnter&&t<=candidate.tExit){return out;}","planeOutsideInterval");
   const checks=[
     ["if at==GI_WCG_INVALID||gi_world_card_grid_owner(at)!=candidate.owner{continue;}","levelWrongOwner"],
     ["if gi_wcg_word(at+14u)!=0u{return out;}","levelSingular","return out;"],
     ["if entry==0u{continue;}","levelNoAddress"],
     ["if entry==0xffffffffu{continue;}","levelCollidedAddress"],
     ["fieldRows[src+1u]+1u!=candidate.owner{continue;}","levelStaleRow"],
     [">numericalPad{continue;}","levelDifferentPlane"],
     ["if !(r>0.0&&r<=4.0){continue;}","levelInvalidRadius"],
     ["geometry_covered(at,l,(p0+c)*.5,dist*.5)){continue;}","levelFootprintOutside"],
     ["if fieldRows[b+46u]!=bitcast<u32>(1.0)&&!(footprint>=r+dist){continue;}","levelMaterialFootprint"]
   ];
   for(const [a,k,ret] of checks)s=branch(s,a,k,ret??"continue;");
   return replace(s,"out.valid=true;out.t=t;out.slot=slot;out.n=realN;return out;",bump("representativeFound")+"out.valid=true;out.t=t;out.slot=slot;out.n=realN;return out;");
 });
 section("fn solve(","var<workgroup> count:atomic<u32>;",s=>{
   s=replace(s,"fgi_store_common(index,vec4u(0),vec4f(0),vec4f(0),vec4f(0));outgoing[index]=vec4f(0);","");
   s=branch(s,"if index>=fgi_path_capacity()||index>=wave.y||index>=arrayLength(&outgoing){return false;}","pathBounds","return false;");
   s=branch(s,"if index>=arrayLength(&origins)||origins[index].w!=1.0||2u*index+1u>=arrayLength(&receipt){return false;}","invalidOrigin","return false;");
   s=branch(s,"if beta.w!=1.0||(local.w!=1.0&&local.w!=2.0)||!gi_wcg_valid(wave.z){return false;}","invalidGrid","return false;");
   // Reject the non-broad receivers in this diagnostic before counting
   // later geometry/field reasons; production still retains their exact hint.
   s=replace(s,"let broad=cone>=.125&&cone<=1.0;","let broad=cone>=.125&&cone<=1.0;if !broad{"+bump("receiverIneligible")+"return false;}"+bump("receiverBroad"));
   s=branch(s,"(original.rules.x&GI_RAY_OWNED_INTERIOR_BIT)!=0u{return false;}","invalidRay","return false;");
   s=branch(s,"if exactSpawn&&(sourceAt>=0x07ffffffu||(sourceAt&3u)!=0u){return false;}","invalidSpawn","return false;");
   s=branch(s,"if spawn&&(source==0u||(floorSpawn&&!(floorT>=0.0&&floorT<=limit))){return false;}","invalidSpawn","return false;");
   s=replace(s,"if q.kind!=1u{return false;}","if q.kind!=1u{if q.kind==2u{"+bump("gridClear")+"}else{"+bump("gridUnknown")+"}return false;}"+bump("gridOccupied"));
   s=branch(s,"if exactSpawn&&q.owner==source{return false;}","sameSource","return false;");
   const a=s.indexOf("   let cap=gi_compact_hit_capacity();let hint="),b=s.indexOf("\n }",a);
   if(a<0||b<0)throw Error("current production hint write not found");
   s=s.slice(0,a)+"   "+bump("uniqueGeometryHint")+s.slice(b);
   s=replace(s,"if !broad{return false;}","");
   s=replace(s,"if floorSpawn&&q.owner==source&&h.t<=floorT{return false;}","if floorSpawn&&q.owner==source&&h.t<=floorT{"+bump("floorSpawn")+"return false;}");
   s=replace(s,"if !h.valid||!(h.t>0.0)||!gi_world_card_grid_unrepresented_clear(ray.origin,ray.direction,near,h.t,wave.z)||h.slot>=arrayLength(&lifeRows){return false;}","if !h.valid||!(h.t>0.0){"+bump("noRepresentative")+"return false;}if !gi_world_card_grid_unrepresented_clear(ray.origin,ray.direction,near,h.t,wave.z)||h.slot>=arrayLength(&lifeRows){"+bump("remainingRiskOrLife")+"return false;}");
   s=replace(s,"atomicOr(&lifeRows[h.slot],1u<<18u);","");
   s=branch(s,"if !(value.w>0.0){return false;}","outgoingInvalid","return false;");
   s=branch(s,"if !gi_field_rgb_valid(result){return false;}","resultInvalid","return false;");
   const end=s.indexOf(" // Retain accumulated local separate");
   if(end<0)throw Error("current production completion writes not found");
   return s.slice(0,end)+" "+bump("widePositive")+"return true;\n}\n";
 });
 const main=code.lastIndexOf("var<workgroup> count:atomic<u32>;");
 if(main<0)throw Error("current production entry not found");
 // Only this private test buffer is writable. The production bindings that
 // are present but not used by the generated entry are absent from auto layout.
 return code.slice(0,main)+`
@group(0) @binding(13) var<storage,read_write> rejectionReasons:array<atomic<u32>>;
fn rejection_bump(i:u32){atomicAdd(&rejectionReasons[i],1u);}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x<actual.w&&id.x<arrayLength(&rays){${bump("issued")}_=solve(id.x,id.x);}
}
`;
}
