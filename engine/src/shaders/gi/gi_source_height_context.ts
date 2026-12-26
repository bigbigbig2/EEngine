import type { NativeMaterialProgram } from "../native/native_material.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";

/** Private source-height query profile. The ordinary hit range remains exactly
 * count GiSceneHit records. A qualified owner extends only attribute/material
 * bindings to two logical ranges and leaves the trace/coverage ranges intact. */
export const GI_SOURCE_HEIGHT_CONTEXT_FACTOR = 1.5;
/** A regular GiSceneHit stays exactly 192B. Two independent six-vec4
 * height contexts fit one extra hit-sized record, rounded for odd count. */
export function giSourceHeightHitBytes(count:number,enabled=true):number {
  return (count+(enabled?Math.ceil(count/2):0))*192;
}
/** Return exactly the six original context vectors; no quantization. */
export const GI_SOURCE_HEIGHT_PACKED_READ_WGSL=/* wgsl */ `
fn gi_read_source_height(packed:GiSceneHit,index:u32)->GiSceneHit{
 var context:GiSceneHit;
 if (index&1u)==0u {
   context.attributes.geometric=bitcast<vec4f>(packed.identity);
   context.attributes.normal=bitcast<vec4f>(packed.geometry);
   context.attributes.uv0Footprint=packed.surface;
   context.attributes.uv1Footprint=packed.uvUnknown;
   context.attributes.color=bitcast<vec4f>(packed.work);
   context.attributes.tangent=packed.attributes.color;
 }else{
   context.attributes.geometric=packed.attributes.geometric;
   context.attributes.normal=packed.attributes.normal;
   context.attributes.uv0Footprint=packed.attributes.tangent;
   context.attributes.uv1Footprint=packed.attributes.uv0Footprint;
   context.attributes.color=packed.attributes.uv1Center;
   context.attributes.tangent=packed.attributes.uv1Footprint;
 }
 return context;
}
`;
/** Distinct invocations write disjoint six-vec4 half-records. Never store
 * the entire shared record (or read/modify/write the sibling's half). */
export const GI_SOURCE_HEIGHT_PACKED_WRITE_WGSL=/* wgsl */ `
fn gi_clear_source_height(logicalCount:u32,index:u32){
 let at=logicalCount+index/2u;
 if (index&1u)==0u {gi_hits[at].geometry.w=0u;}
 else {gi_hits[at].attributes.normal.w=0.0;}
}
fn gi_write_source_height(logicalCount:u32,index:u32,context:GiSceneHit){
 let at=logicalCount+index/2u;
 if (index&1u)==0u {
   gi_hits[at].identity=bitcast<vec4u>(context.attributes.geometric);
   gi_hits[at].geometry=bitcast<vec4u>(context.attributes.normal);
   gi_hits[at].surface=context.attributes.uv0Footprint;
   gi_hits[at].uvUnknown=context.attributes.uv1Footprint;
   gi_hits[at].work=bitcast<vec4u>(context.attributes.color);
   gi_hits[at].attributes.color=context.attributes.tangent;
 }else{
   gi_hits[at].attributes.geometric=context.attributes.geometric;
   gi_hits[at].attributes.normal=context.attributes.normal;
   gi_hits[at].attributes.tangent=context.attributes.uv0Footprint;
   gi_hits[at].attributes.uv0Footprint=context.attributes.uv1Footprint;
   gi_hits[at].attributes.uv1Center=context.attributes.color;
   gi_hits[at].attributes.uv1Footprint=context.attributes.tangent;
 }
}
`;

export function giProgramNeedsSourceHeight(program: NativeMaterialProgram): boolean {
  return program.outputs._eeAuthoredHeight!==undefined || program.outputs._eeClosureDiffuseHeight !== undefined ||
    program.outputs._eeClosureGlossyHeight !== undefined;
}

/** Same frozen triangle, barycentric footprint and raw source attributes as
 * actual world/reflection hit. The existing hit record's tail is a separate
 * qualified context, not a second hit. No use of camera or a fixed UV offset. */
export const GI_SOURCE_HEIGHT_CONTEXT_WGSL = /* wgsl */ `
const GI_SOURCE_HEIGHT_FLAG: u32 = ${GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u;
fn gi_source_height_context(first:vec3f,second:vec3f,p0:vec3f,p1:vec3f,p2:vec3f,
    c0:vec4f,c1:vec4f,c2:vec4f,bary:vec2f,neighbors:vec4f,
    normal:vec3f,objectToWorld:array<f32,12>,valid:bool) -> GiSceneHit {
  var tail:GiSceneHit;
  let dx=first*neighbors.x+second*neighbors.y;
  let dy=first*neighbors.z+second*neighbors.w;
  let local=p0+(p1-p0)*bary.x+(p2-p0)*bary.y;
  let localX=local+(p1-p0)*neighbors.x+(p2-p0)*neighbors.y;
  let localY=local+(p1-p0)*neighbors.z+(p2-p0)*neighbors.w;
  let color=c0+(c1-c0)*bary.x+(c2-c0)*bary.y;
  let colorX=color+(c1-c0)*neighbors.x+(c2-c0)*neighbors.y;
  let colorY=color+(c1-c0)*neighbors.z+(c2-c0)*neighbors.w;
  let scale=length(vec3f(dot(vec3f(objectToWorld[0],objectToWorld[1],objectToWorld[2]),normal),
    dot(vec3f(objectToWorld[4],objectToWorld[5],objectToWorld[6]),normal),
    dot(vec3f(objectToWorld[8],objectToWorld[9],objectToWorld[10]),normal)));
  let area=length(cross(dx,dy));
  let okay=valid && area>0.0 && area<1.0e20 && scale>0.0 && scale<1.0e20 &&
    all(abs(localX)<vec3f(1.0e20)) && all(abs(localY)<vec3f(1.0e20)) &&
    all(abs(colorX)<vec4f(1.0e20)) && all(abs(colorY)<vec4f(1.0e20));
  tail.attributes.geometric=vec4f(dx,scale);
  tail.attributes.normal=vec4f(dy,f32(okay));
  tail.attributes.uv0Footprint=vec4f(localX,1.0);
  tail.attributes.uv1Footprint=vec4f(localY,1.0);
  tail.attributes.color=colorX;
  tail.attributes.tangent=colorY;
  return tail;
}
// Point profile stores true derivatives, never finite offset positions.
fn gi_source_height_point_context(first:vec3f,second:vec3f,p0:vec3f,p1:vec3f,p2:vec3f,
    c0:vec4f,c1:vec4f,c2:vec4f,bary:vec2f,jac:vec4f,
    normal:vec3f,objectToWorld:array<f32,12>,valid:bool)->GiSceneHit{
 var tail=gi_source_height_context(first,second,p0,p1,p2,c0,c1,c2,bary,jac,normal,objectToWorld,valid);
 let lx=(p1-p0)*jac.x+(p2-p0)*jac.y;let ly=(p1-p0)*jac.z+(p2-p0)*jac.w;
 let cx=(c1-c0)*jac.x+(c2-c0)*jac.y;let cy=(c1-c0)*jac.z+(c2-c0)*jac.w;
 let okay=tail.attributes.normal.w==1.0&&all(abs(lx)<=vec3f(1.0e20))&&all(abs(ly)<=vec3f(1.0e20))&&
   all(abs(cx)<=vec4f(1.0e20))&&all(abs(cy)<=vec4f(1.0e20));
 tail.attributes.normal.w=select(0.0,2.0,okay);
 tail.attributes.uv0Footprint=vec4f(lx,0.0);tail.attributes.uv1Footprint=vec4f(ly,0.0);
 tail.attributes.color=cx;tail.attributes.tangent=cy;
 return tail;
}
`;
