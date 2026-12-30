import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_WGSL} from "../../gpu/GpuInstanceAbi.js";
import {GEOMETRY_QUERY_INSTANCE_WGSL} from "../../gpu/GeometryQueryInstanceAbi.js";
import {GI_WORLD_LOCAL_THIN_AXIS_MAX_M,GI_WORLD_SDF_COARSE_VOXEL} from "./gi_world_sdf.js";

/** Private projection of the *actual current* top-level heap. The same
 * packet is consumed by broad SDF risk queries and exact local-interface
 * competing-geometry checks. No authored per-instance render certificate,
 * CPU AABB rebuild, or all-scene filter at the consumer.
 *
 * Header [nodeCapacity=2*leafLimit,version=2,lease,leafLimit].
 * 32B/node: actual world low, ordinal, world high, flags (active=1, broad SDF risk=2, omitted exact opaque/Alpha shadow=4).
 * The internal risk bit is the OR of its actual risk leaves. */
export const GI_CURRENT_RISK_PROJECTION_WGSL=/* wgsl */`
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
struct TopNode { low:vec3f, ordinal:u32, high:vec3f, occupied:u32 }
@group(0) @binding(0) var<storage,read> top:array<TopNode>;
@group(0) @binding(1) var<storage,read> sources:array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(3) var<storage,read> sourceMasks:array<u32>; // missing, dynamic
@group(0) @binding(4) var<uniform> params:vec4u; // leafLimit, source count, lease, mask words
@group(0) @binding(5) var<storage,read_write> projected:array<atomic<u32>>;
fn write3(at:u32,v:vec3f){let w=bitcast<vec3u>(v);atomicStore(&projected[at],w.x);atomicStore(&projected[at+1u],w.y);atomicStore(&projected[at+2u],w.z);}
@compute @workgroup_size(64) fn project(@builtin(global_invocation_id) id:vec3u){
 let n=id.x;let count=params.x*2u;
 if n>=count{return;}
 if n==0u{
   atomicStore(&projected[0],count);atomicStore(&projected[1],2u);atomicStore(&projected[2],params.z);atomicStore(&projected[3],params.x);
   // Node zero is reserved; its first three words hold the actual global
   // affine rounding envelope accumulated in mark (positive-float bits).
   for(var k=0u;k<8u;k++){atomicStore(&projected[4u+k],0u);}
   return;
 }
 let q=top[n];let at=4u+n*8u;
 write3(at,q.low);atomicStore(&projected[at+3u],q.ordinal);write3(at+4u,q.high);
 var flags=select(0u,1u,q.occupied!=0u);
 if flags!=0u&&n>=params.x{
   let k=q.ordinal;
   // Malformed/missing transforms never grant an empty segment. The real
   // TLAS emits an unbounded leaf for missing current query support.
   var risky=k>=params.y||k>=arrayLength(&sources)||k>=arrayLength(&transforms);
   var omittedShadow=risky;
   var omittedNonTransShadow=risky;
   var omittedAlphaShadow=risky;
   if !risky{
     let source=sources[k];let t=transforms[k];let mw=k>>5u;
     let bit=1u<<(k&31u);
     // Exact opaque|Alpha shadow already traverses ordinary rigid/dynamic,
     // thin and Alpha geometry. Only actual unresolved/omitted source classes
     // need the additional segment guard after a *valid* exact result.
     let missing=mw>=params.w||(sourceMasks[mw]&bit)!=0u;
     let unknownTransform=(t.shardGenerationMaskFlags[3]&0x80000000u)!=0u||t.shardGenerationMaskFlags[2]==0u;
     omittedNonTransShadow=(source.flags&${F.CastsShadow}u)!=0u&&(
       (source.flags&${F.GeometryPending|F.WindAnimated|F.MotionInvalid|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor}u)!=0u||
       missing||unknownTransform);
     omittedShadow=omittedNonTransShadow||((source.flags&${F.CastsShadow|F.Transparent}u)==${F.CastsShadow|F.Transparent}u);
     omittedAlphaShadow=omittedShadow||((source.flags&${F.CastsShadow|F.AlphaTested}u)==${F.CastsShadow|F.AlphaTested}u);
     risky=(source.flags&${F.Transparent|F.AlphaTested|F.DynamicShadowCaster|F.MotionNonIdentity|F.MotionInvalid|F.GeometryPending|F.WindAnimated|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor|F.Unlit}u)!=0u||
      source.dynamic_revision!=0u||(t.shardGenerationMaskFlags[3]&0x80000000u)!=0u||t.shardGenerationMaskFlags[2]==0u||
      mw>=params.w||(sourceMasks[mw]&bit)!=0u||(sourceMasks[params.w+mw]&bit)!=0u;
     let ext=q.high-q.low;
     let a=source.current_affine_0;let b=source.current_affine_1;let c=source.current_affine_2;
     let modelSize=source.bounds_max.xyz-source.bounds_min.xyz;
     let localAxis=modelSize*vec3f(length(vec3f(a.x,b.x,c.x)),length(vec3f(a.y,b.y,c.y)),length(vec3f(a.z,b.z,c.z)));
     risky=risky||!all(localAxis>=vec3f(0.0))||!all(ext>=vec3f(0.0))||
      max(ext.x,max(ext.y,ext.z))<=${GI_WORLD_SDF_COARSE_VOXEL*.7+1e-5}||
      min(localAxis.x,min(localAxis.y,localAxis.z))<=${GI_WORLD_LOCAL_THIN_AXIS_MAX_M+1e-5};
   }
   if risky||omittedShadow{flags|=2u;}
   if omittedShadow{flags|=4u;}
   if omittedAlphaShadow{flags|=8u;}
   if omittedNonTransShadow{flags|=16u;}
 }
 atomicStore(&projected[at+7u],flags);
}
// A separate ordered dispatch propagates only actual risk leaves. All source
// membership and bounds were completely overwritten by project first.
var<workgroup> roundingX:atomic<u32>;var<workgroup> roundingY:atomic<u32>;var<workgroup> roundingZ:atomic<u32>;
@compute @workgroup_size(64) fn mark(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&roundingX,0u);atomicStore(&roundingY,0u);atomicStore(&roundingZ,0u);}
 workgroupBarrier();
 let leaf=params.x+id.x;let at=4u+leaf*8u;var flags=0u;
 if id.x<params.x{flags=atomicLoad(&projected[at+7u]);}
 if (flags&1u)!=0u{
  let ordinal=atomicLoad(&projected[at+3u]);var pad=vec3f(3e30);
  if ordinal<params.y&&ordinal<arrayLength(&sources){
   let source=sources[ordinal];let m=max(abs(source.bounds_min.xyz),abs(source.bounds_max.xyz));
   let a=abs(source.current_affine_0);let b=abs(source.current_affine_1);let c=abs(source.current_affine_2);
   let magnitude=vec3f(dot(a.xyz,m)+a.w,dot(b.xyz,m)+b.w,dot(c.xyz,m)+c.w);
   // Conservative IEEE f32 affine products/sums including large cancellation.
   if all(magnitude>=vec3f(0.0))&&all(magnitude<=vec3f(8.5e37)){pad=magnitude*9.536743164e-7+vec3f(9.4039548e-38);}
  }
  let bits=bitcast<vec3u>(pad);atomicMax(&roundingX,bits.x);atomicMax(&roundingY,bits.y);atomicMax(&roundingZ,bits.z);
 }
 workgroupBarrier();
 if lid==0u{
  atomicMax(&projected[4],atomicLoad(&roundingX));atomicMax(&projected[5],atomicLoad(&roundingY));atomicMax(&projected[6],atomicLoad(&roundingZ));
 }
 let riskBits=flags&30u;
 if riskBits==0u{return;}
 var p=leaf>>1u;
 while p>0u{
   let previous=atomicOr(&projected[4u+p*8u+7u],riskBits);
   // Another risk leaf may have already propagated this exact subtree.
   if (previous&riskBits)==riskBits{return;}p=p>>1u;
 }
}
`;
