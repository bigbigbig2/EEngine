import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl } from "./gi_scene_material.js";
import { giForwardPathWgsl } from "./gi_forward_incident.js";
import { GI_SECONDARY_NUMERIC_WGSL } from "./gi_forward_secondary.js";

/** One actual lane partition for every hit frontier. One packed two-word
 * entry per admitted lane; ordinary and complex append at opposite ends of
 * the same arena, so neither class reserves a second capacity or loses work. */
export type SecondaryEventClass = "all" | "ordinary" | "complex" | "solid";
export const GI_SECONDARY_EVENT_LANE_BYTES = 8;
export const GI_SECONDARY_EVENT_ARGS_BYTES = 32;
export function secondaryEventScratchBytes(capacity:number,terminalFrontier=false,optical=false):number {
  const lanes=Math.max(16,capacity*GI_SECONDARY_EVENT_LANE_BYTES);
  return lanes+2*GI_SECONDARY_EVENT_ARGS_BYTES+16+(terminalFrontier?lanes+(optical?4:2)*GI_SECONDARY_EVENT_ARGS_BYTES:0);
}
/** Layout capability, never a shading-quality or scene-size switch. */
export function canPartitionSecondaryEvents(maxStorageBuffers:number,extended:boolean,dielectric:boolean,medium:boolean,currentField=false):boolean {
  return maxStorageBuffers>=16&&(extended||dielectric||medium||currentField);
}

// Private current-command activity bank. Each encoded wave gets a separate
// indirect gate, written by its actual partition, never by its own tail.
// Distinct read/write resources avoid the WebGPU indirect-storage alias rule.
export const GI_SECONDARY_EVENT_GATE_COUNT=64;
export function secondaryEventGateBytes(minStorageAlignment:number):number {
 return GI_SECONDARY_EVENT_GATE_COUNT*Math.max(16,minStorageAlignment);
}
export const GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read_write> nextArgs:array<u32>;
@group(0) @binding(1) var<storage,read_write> ordinaryArgs:array<u32>;
@group(0) @binding(2) var<storage,read_write> complexArgs:array<u32>;
@group(0) @binding(3) var<storage,read_write> localArgs:array<u32>;
@group(0) @binding(4) var<storage,read_write> alternateArgs:array<u32>;
@group(0) @binding(5) var<storage,read_write> gates:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) lane:u32){
 let stride=arrayLength(&gates)/${GI_SECONDARY_EVENT_GATE_COUNT}u;
 let g=lane*stride;
 gates[g]=0u;gates[g+1u]=1u;gates[g+2u]=1u;gates[g+3u]=0u;
 if lane<12u{let v=select(0u,1u,(lane&3u)==1u||(lane&3u)==2u);nextArgs[lane]=v;alternateArgs[lane]=v;}
 if lane<4u{localArgs[lane]=select(0u,1u,lane==1u||lane==2u);}
 if lane<8u{let v=select(0u,1u,(lane&3u)==1u||(lane&3u)==2u);ordinaryArgs[lane]=v;complexArgs[lane]=v;}
}
`;

// Reset all next-frontier args and the two class counts once. No per-class
// reset, no readback, and no consumer of a previous wave's stale counters.
export const GI_SECONDARY_EVENT_RESET_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read_write> nextArgs:array<u32>;
@group(0) @binding(1) var<storage,read_write> ordinaryArgs:array<u32>;
@group(0) @binding(2) var<storage,read_write> complexArgs:array<u32>;
@group(0) @binding(3) var<storage,read_write> localArgs:array<u32>;
@compute @workgroup_size(1) fn main(){
 for(var i=0u;i<12u;i++){nextArgs[i]=select(0u,1u,(i&3u)==1u||(i&3u)==2u);}
 for(var i=0u;i<4u;i++){localArgs[i]=select(0u,1u,i==1u||i==2u);}
 for(var i=0u;i<8u;i++){
   let v=select(0u,1u,(i&3u)==1u||(i&3u)==2u);ordinaryArgs[i]=v;complexArgs[i]=v;
 }
}
`;

/** The compact output tail already owns one 64-lane maintenance group.
 * It pads the emitted rays and initializes the OTHER frontier and both
 * class counters for the following actual wave in that same dispatch.
 * The first primary wave initializes once via GI_SECONDARY_EVENT_RESET. */
export const GI_SECONDARY_EVENT_TAIL_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(1) var<uniform> actual:vec4u;
@group(0) @binding(2) var<storage,read_write> nextArgs:array<u32>;
@group(0) @binding(3) var<storage,read_write> ordinaryArgs:array<u32>;
@group(0) @binding(4) var<storage,read_write> complexArgs:array<u32>;
@group(0) @binding(5) var<storage,read_write> localArgs:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lane:u32){
 if lane<12u{nextArgs[lane]=select(0u,1u,(lane&3u)==1u||(lane&3u)==2u);}
 if lane<4u{localArgs[lane]=select(0u,1u,lane==1u||lane==2u);}
 if lane<8u{let v=select(0u,1u,(lane&3u)==1u||(lane&3u)==2u);ordinaryArgs[lane]=v;complexArgs[lane]=v;}
 let i=actual.w+lane;let end=((actual.w+63u)/64u)*64u;
 if i<end&&i<arrayLength(&rays){var empty:GiSceneRay;rays[i]=empty;}
}
`;

/** Terminal-required and scatter frontiers have independent indirect storage.
 * All counters reset in the original actual maintenance group. */
/** The already-required active maintenance group also owns local-interface
 * exact/material queue reset. Both queues are consumed before this tail. */
function giSecondaryLocalQueueReset(source:string,at:number):string{
 return source.replace("@compute",`@group(0) @binding(${at}) var<storage,read_write> worldSelected:array<u32>;
@group(0) @binding(${at+1}) var<storage,read_write> materialSelected:array<u32>;
@group(0) @binding(${at+2}) var<storage,read_write> extension:vec4u;
@compute`).replace("if lane<4u{localArgs",`if lane<12u{let v=select(0u,1u,(lane&3u)==1u||(lane&3u)==2u);worldSelected[lane]=v;materialSelected[lane]=v;}
 if lane==12u||lane==13u{worldSelected[lane]=0u;}
 if lane==0u{extension=vec4u(0u);}
 if lane<4u{localArgs`);
}
function giSecondaryOpticalQueueReset(source:string,at:number,lane:string):string{
 return source.replace("@compute",`@group(0) @binding(${at}) var<storage,read_write> solidArgs:array<u32>;
@group(0) @binding(${at+1}) var<storage,read_write> residualArgs:array<u32>;
@compute`).replace(`complexArgs[${lane}]=v;`,`complexArgs[${lane}]=v;solidArgs[${lane}]=v;residualArgs[${lane}]=v;`);
}
export function giSecondaryEventResetWgsl(terminal=false,active=false,localQueues=false,optical=false):string{
 const source=active?GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL:GI_SECONDARY_EVENT_RESET_WGSL;
 if(!terminal){if(localQueues||optical)throw new Error("Local/optical exact queues use the active terminal arena");return source;}
 const at=active?6:4;const lane=active?"lane":"i";
 const v=source.replace("@compute",`@group(0) @binding(${at}) var<storage,read_write> terminalOrdinaryArgs:array<u32>;
@group(0) @binding(${at+1}) var<storage,read_write> terminalComplexArgs:array<u32>;
@compute`).replace(`ordinaryArgs[${lane}]=v;complexArgs[${lane}]=v;`,`ordinaryArgs[${lane}]=v;complexArgs[${lane}]=v;terminalOrdinaryArgs[${lane}]=v;terminalComplexArgs[${lane}]=v;`);
 if(localQueues&&!active)throw new Error("Local exact queue fusion requires actual active reset");const local=localQueues?giSecondaryLocalQueueReset(v,at+2):v;return optical?giSecondaryOpticalQueueReset(local,at+2+(localQueues?3:0),lane):local;
}
export function giSecondaryEventTailWgsl(terminal=false,localQueues=false,optical=false):string{
 if(!terminal){if(localQueues||optical)throw new Error("Local/optical exact queues use the active terminal arena");return GI_SECONDARY_EVENT_TAIL_WGSL;}
 const v=GI_SECONDARY_EVENT_TAIL_WGSL.replace("@compute",`@group(0) @binding(6) var<storage,read_write> terminalOrdinaryArgs:array<u32>;
@group(0) @binding(7) var<storage,read_write> terminalComplexArgs:array<u32>;
@compute`).replace("ordinaryArgs[lane]=v;complexArgs[lane]=v;","ordinaryArgs[lane]=v;complexArgs[lane]=v;terminalOrdinaryArgs[lane]=v;terminalComplexArgs[lane]=v;");
 const local=localQueues?giSecondaryLocalQueueReset(v,8):v;return optical?giSecondaryOpticalQueueReset(local,localQueues?11:8,"lane"):local;
}
/** CPU/TS admission and WGSL use the same physical event partition:
 * ordinary = actual base/independent opaque closure outside a qualified
 * solid medium, not a volume scattering event. Every other lane is retained
 * for the complete complex solver, including invalid/unresolved facts. */
export function giSecondaryEventPartitionWgsl(continuation:boolean,dielectric:boolean,medium:boolean,activityGate=false,compactMaterials=false,terminalFrontier=false,lightingField=false,evaluateFieldInTerminal=true):string{
 const terminal=terminalFrontier&&continuation;if(terminal&&(!compactMaterials||(!dielectric&&!medium&&!lightingField)))throw new Error("Terminal frontier needs actual packed optical, gas or current scene field");
 return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(dielectric,medium,false)}
${GI_SECONDARY_NUMERIC_WGSL}
@group(0) @binding(0) var<uniform> count:vec4u;
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> paths:array<vec4u>;
@group(0) @binding(3) var<storage,read> exactMaterials:array<${compactMaterials?"u32":"GiSecondaryMaterial"}>;
${compactMaterials?giCompactMaterialArenaWgsl("exactMaterials",false):""}
@group(0) @binding(4) var<storage,read_write> lanes:array<vec2u>;
@group(0) @binding(5) var<storage,read_write> ordinaryArgs:array<atomic<u32>>;
@group(0) @binding(6) var<storage,read_write> complexArgs:array<atomic<u32>>;
${continuation?'@group(0) @binding(7) var<storage,read> sourceMap:array<u32>;':''}
${activityGate?'@group(0) @binding(8) var<storage,read_write> actualGate:array<u32>;':''}
${terminal?`@group(0) @binding(9) var<storage,read> hitFacts:array<u32>;
@group(0) @binding(10) var<storage,read_write> terminalLanes:array<vec2u>;
@group(0) @binding(11) var<storage,read_write> terminalOrdinaryArgs:array<atomic<u32>>;
@group(0) @binding(12) var<storage,read_write> terminalComplexArgs:array<atomic<u32>>;
var<workgroup> termOrdN:atomic<u32>;var<workgroup> termComplexN:atomic<u32>;
var<workgroup> termOrdBase:u32;var<workgroup> termComplexBase:u32;`:""}
var<workgroup> ordinaryN:atomic<u32>;
var<workgroup> complexN:atomic<u32>;
var<workgroup> ordinaryBase:u32;
var<workgroup> complexBase:u32;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_id) local:vec3u){
 if local.x==0u{atomicStore(&ordinaryN,0u);atomicStore(&complexN,0u);ordinaryBase=0u;complexBase=0u;${terminal?"atomicStore(&termOrdN,0u);atomicStore(&termComplexN,0u);termOrdBase=0u;termComplexBase=0u;":""}}
 workgroupBarrier();
 let i=id.x;var index=0u;var event=${terminal?"4u":"2u"};var slot=0u;var localSolid=false;
 ${activityGate?'if i==0u&&count.w>0u{actualGate[0]=1u;}':''}
 if i<count.w&&i<wave.y&&i<${compactMaterials?"gi_compact_material_capacity()":"arrayLength(&exactMaterials)"}${continuation?'&&i<arrayLength(&sourceMap)':''}{
   index=${continuation?'sourceMap[i]':'i'};
   ${continuation&&dielectric&&compactMaterials?'localSolid=(index&0x80000000u)!=0u;index&=0x7fffffffu;':''}
   if index<wave.y&&index<fgi_path_capacity(){
     let state=fgi_state(index).x;
     // A receiver already physically complete is never reseeded. Unknown
     // and pending lanes are not declared terminal by this partition.
     if state!=2u{
       if localSolid{event=1u;slot=atomicAdd(&complexN,1u);}else{
       var ordinary=false;${terminal?"var terminalMaterial=false;":""}
       ${medium?'let tag=fgi_sky_source(index).z;if tag==1.0||tag==2.0{':''}
       let s=${compactMaterials?"gi_compact_material_load(i)":"exactMaterials[i]"};let kind=bitcast<u32>(s.glossy.w);
       ordinary=kind<=2u&&s.energy.w==1.0;
       ${terminal?"terminalMaterial=s.energy.w==2.0||(ordinary&&all(s.diffuse.rgb==vec3f(0.0))&&all(s.specular==vec4f(0.0)));":""}
       ${medium?'}':''}
       ${dielectric?`let h=fgi_medium_header(index);let eta=bitcast<f32>(h.w);ordinary=ordinary&&h.x==0u&&h.z==1u&&eta>0.0&&eta<=3.402823466e38;`:''}
       ${terminal?`// Terminal work is required for a real environment escape, singular
       // delta overlap, native terminal emission, zero scatter, or uncertain
       // hit. Surface/volume scatter has no terminal contribution, and the
       // medium prefix is already folded before this event classification.
       let gasTag=${medium?"fgi_sky_source(index).z":"1.0"};let hitState=hitFacts[i*20u];
       let needed=state==1u&&(gasTag==1.0||gasTag==2.0)&&(fgi_throughput(index).w==2.0||hitState!=1u||terminalMaterial${lightingField&&evaluateFieldInTerminal?"||ordinary":""});
       event=select(1u,0u,ordinary)+select(0u,2u,needed);
       if needed{if ordinary{slot=atomicAdd(&termOrdN,1u);}else{slot=atomicAdd(&termComplexN,1u);}}else if ordinary{slot=atomicAdd(&ordinaryN,1u);}else{slot=atomicAdd(&complexN,1u);}`:`event=select(1u,0u,ordinary);
       if ordinary{slot=atomicAdd(&ordinaryN,1u);}else{slot=atomicAdd(&complexN,1u);}` }
       }
     }
   }
 }
 workgroupBarrier();
 if local.x==0u{
   let a=atomicLoad(&ordinaryN);let b=atomicLoad(&complexN);
   if a>0u{ordinaryBase=atomicAdd(&ordinaryArgs[3],a);let end=ordinaryBase+a;atomicMax(&ordinaryArgs[0],(end+31u)/32u);atomicMax(&ordinaryArgs[4],(end+63u)/64u);atomicMax(&ordinaryArgs[7],end);}
   if b>0u{complexBase=atomicAdd(&complexArgs[3],b);let end=complexBase+b;atomicMax(&complexArgs[0],(end+31u)/32u);atomicMax(&complexArgs[4],(end+63u)/64u);atomicMax(&complexArgs[7],end);}
   ${terminal?`let ta=atomicLoad(&termOrdN);let tb=atomicLoad(&termComplexN);
   if ta>0u{termOrdBase=atomicAdd(&terminalOrdinaryArgs[3],ta);let end=termOrdBase+ta;atomicMax(&terminalOrdinaryArgs[0],(end+31u)/32u);atomicMax(&terminalOrdinaryArgs[4],(end+63u)/64u);atomicMax(&terminalOrdinaryArgs[7],end);}
   if tb>0u{termComplexBase=atomicAdd(&terminalComplexArgs[3],tb);let end=termComplexBase+tb;atomicMax(&terminalComplexArgs[0],(end+31u)/32u);atomicMax(&terminalComplexArgs[4],(end+63u)/64u);atomicMax(&terminalComplexArgs[7],end);}`:""}
 }
 workgroupBarrier();
 if event==0u{
   let at=ordinaryBase+slot;if at<wave.y&&at<arrayLength(&lanes){lanes[at]=vec2u(i,index);}
 }else if event==1u{
   let at=complexBase+slot;if at<wave.y&&wave.y<=arrayLength(&lanes){lanes[wave.y-1u-at]=vec2u(i|select(0u,0x80000000u,localSolid),index);}
 }${terminal?`else if event==2u{let at=termOrdBase+slot;if at<wave.y&&at<arrayLength(&terminalLanes){terminalLanes[at]=vec2u(i,index);}}
 else if event==3u{let at=termComplexBase+slot;if at<wave.y&&wave.y<=arrayLength(&terminalLanes){terminalLanes[wave.y-1u-at]=vec2u(i,index);}}`:""}
}
`;}

/** Once terminal processing has consumed its entries, that arena is the
 * actual solid-interface/residual scatter list. No second capacity arena;
 * assignments are disjoint and every positive complex event has an owner.
 * Same wave's Native closure is authoritative: no scene-wide capability or
 * authored-name inference. Unproven/invalid/coat/thin/volume remains generic. */
export function giSecondarySolidScatterPartitionWgsl(medium:boolean):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(true,medium,false)}
@group(0) @binding(0) var<uniform> count:vec4u;
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> paths:array<vec4u>;
@group(0) @binding(3) var<storage,read> exactMaterials:array<u32>;
${giCompactMaterialArenaWgsl("exactMaterials",false)}
@group(0) @binding(4) var<storage,read> complexLanes:array<vec2u>;
@group(0) @binding(5) var<storage,read_write> opticalLanes:array<vec2u>;
@group(0) @binding(6) var<storage,read_write> solidArgs:array<atomic<u32>>;
@group(0) @binding(7) var<storage,read_write> residualArgs:array<atomic<u32>>;
var<workgroup> nSolid:atomic<u32>;var<workgroup> nResidual:atomic<u32>;
var<workgroup> solidBase:u32;var<workgroup> residualBase:u32;
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0))&&all(v<=vec3f(3.402823466e38));}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&nSolid,0u);atomicStore(&nResidual,0u);solidBase=0u;residualBase=0u;}workgroupBarrier();
 var row=vec2u(0);var valid=false;var solid=false;var slot=0u;
 if id.x<count.w&&id.x<wave.y&&wave.y<=arrayLength(&complexLanes){
   row=complexLanes[wave.y-1u-id.x];let localSolid=(row.x&0x80000000u)!=0u;row.x&=0x7fffffffu;valid=row.x<wave.y&&row.y<wave.y&&row.y<fgi_path_capacity()&&fgi_state(row.y).x!=2u;
   if valid{
     if localSolid{solid=true;}else{
     let h=fgi_medium_header(row.y);let eta=bitcast<f32>(h.w);
     ${medium?"let tag=fgi_sky_source(row.y).z;let surface=tag==1.0||tag==2.0;":"let surface=true;"}
     let base=gi_compact_material_load(row.x);let kind=bitcast<u32>(base.glossy.w);
     if surface&&h.z==1u&&h.x<=GI_MEDIUM_MAX_DEPTH&&eta>0.0&&eta<=3.402823466e38&&base.energy.w==1.0&&base.emission.w==1.0&&(kind==6u||kind==7u)&&gi_compact_material_extension_valid(row.x){
       let tail=gi_compact_material_extension_load(row.x);
       solid=tail.normal.z==0.0&&tail.normal.y==0.0&&tail.glossy.w==0.0;
     }
     }
     if solid{slot=atomicAdd(&nSolid,1u);}else{slot=atomicAdd(&nResidual,1u);}
   }
 }
 workgroupBarrier();
 if lid==0u{
   let n=atomicLoad(&nSolid);let r=atomicLoad(&nResidual);
   if n>0u{solidBase=atomicAdd(&solidArgs[3],n);let end=solidBase+n;atomicMax(&solidArgs[0],(end+31u)/32u);atomicMax(&solidArgs[4],(end+63u)/64u);atomicMax(&solidArgs[7],end);}
   if r>0u{residualBase=atomicAdd(&residualArgs[3],r);let end=residualBase+r;atomicMax(&residualArgs[0],(end+31u)/32u);atomicMax(&residualArgs[4],(end+63u)/64u);atomicMax(&residualArgs[7],end);}
 }workgroupBarrier();
 if valid&&wave.y<=arrayLength(&opticalLanes){if solid{opticalLanes[solidBase+slot]=row;}else{opticalLanes[wave.y-1u-residualBase-slot]=row;}}
}
`;}
