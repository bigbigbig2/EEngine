import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE as STRIDE} from "../../gpu/GpuInstanceAbi.js";
import type {GpuScene} from "../../gpu/GpuScene.js";
import type {GpuRenderWorldRuntime} from "../../gpu/GpuRenderWorld.js";
import {secondaryOpticalWorldBox,type SecondaryOpticalBox} from "./SecondaryMediumBounds.js";
import {GI_WORLD_LOCAL_THIN_AXIS_MAX_M,GI_WORLD_SDF_COARSE_VOXEL} from "../../shaders/gi/gi_world_sdf.js";

export const GI_BROAD_UNCERTAIN_REASON=Object.freeze({optical:1,alpha:2,dynamic:4,pending:8,small:16,thin:32,missing:64,unlit:128,impostor:256,wpo:512});
export interface GiBroadUncertainBox extends SecondaryOpticalBox {readonly ordinal:number;readonly reason:number}
export interface GiBroadUncertainBounds {readonly active:boolean;readonly complete:boolean;readonly boxes:readonly GiBroadUncertainBox[];readonly candidateCount:number;readonly unboundedCount:number;readonly allBoxes?:readonly GiBroadUncertainBox[]}
const key=(p:number,g:number,a:number)=>p+":"+g+":"+a;
/** Actual same-transaction CPU instance records, not camera visibility or
 * scene nodes. All known excluded SDF geometry is represented by a physical
 * conservative source world box. No fixed prefix: caller may conservatively
 * union a tail when its private GPU bounds ABI is smaller. Missing/unbounded
 * source data is explicit incomplete and must retain exact fallback. */
export function collectBroadUncertainBounds(records:DataView,count:number,certified:(geometry:number)=>readonly number[]|undefined,dynamicMask?:Uint32Array,missingAssets?:ReadonlySet<string>,windMaxDisplacement?:number):GiBroadUncertainBounds{
 let complete=true,candidateCount=0,unboundedCount=0;const boxes:GiBroadUncertainBox[]=[],allBoxes:GiBroadUncertainBox[]=[];
 if(!Number.isSafeInteger(count)||count<0||records.byteLength<count*STRIDE)return {active:true,complete:false,boxes:[],candidateCount:0,unboundedCount:1};
 for(let i=0;i<count;i++){
  const o=i*STRIDE,flags=records.getUint32(o+O.flags,true);if((flags&F.Active)===0)continue;
  const asset=records.getUint32(o+O.geometry_record_index,true),product=records.getUint32(o+O.product_table_slot,true),generation=records.getUint32(o+O.geometry_generation,true);
  let reason=0;
  if(flags&F.Transparent)reason|=GI_BROAD_UNCERTAIN_REASON.optical;
  if(flags&F.AlphaTested)reason|=GI_BROAD_UNCERTAIN_REASON.alpha;
  if(flags&(F.DynamicShadowCaster|F.MotionNonIdentity|F.MotionInvalid)||records.getUint32(o+O.dynamic_revision,true)!==0||
     ((dynamicMask?.[i>>>5]??0)&(1<<(i&31)))!==0)reason|=GI_BROAD_UNCERTAIN_REASON.dynamic;
  if(flags&F.GeometryPending)reason|=GI_BROAD_UNCERTAIN_REASON.pending;
  if(flags&F.WindAnimated)reason|=GI_BROAD_UNCERTAIN_REASON.wpo;
  if(flags&(F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor))reason|=GI_BROAD_UNCERTAIN_REASON.impostor;
  if(flags&F.Unlit)reason|=GI_BROAD_UNCERTAIN_REASON.unlit;
  if(missingAssets?.has(key(product,generation,asset)))reason|=GI_BROAD_UNCERTAIN_REASON.missing;
  // This bound is authored local geometry, certified for actual resident
  // virtual geometry where available, never an instance sphere proxy.
  const local=(flags&F.VirtualGeometry)!==0?certified(asset):
   [...Array.from({length:3},(_,j)=>records.getFloat32(o+O.bounds_min+j*4,true)),...Array.from({length:3},(_,j)=>records.getFloat32(o+O.bounds_max+j*4,true))];
  const affine=Array.from({length:12},(_,j)=>records.getFloat32(o+O.current_affine+j*4,true));
  const world=local?secondaryOpticalWorldBox(local,affine):null;
  if(!world||!local){
   // Without a certified bound even a supposedly ordinary instance cannot
   // prove it escapes the actual coarse composition's small geometry cut.
   complete=false;unboundedCount++;candidateCount++;continue;
  }
  const ext=world.max.map((v,j)=>v-world.min[j]!);
  if(Math.max(...ext)<=GI_WORLD_SDF_COARSE_VOXEL*.7+1e-5)reason|=GI_BROAD_UNCERTAIN_REASON.small;
  const lengths=[0,1,2].map(j=>(local[3+j]!-local[j]!)*Math.hypot(affine[j*4]!,affine[j*4+1]!,affine[j*4+2]!));
  if(Math.min(...lengths)<GI_WORLD_LOCAL_THIN_AXIS_MAX_M+1e-5)reason|=GI_BROAD_UNCERTAIN_REASON.thin;
  if(reason)candidateCount++;
  // Actual current WorldSceneQuery.windQualification can supply the same
  // finite world-space final-displacement clamp used by the WPO shader.
  // No stale/default amplitude, no guessed per-material wind envelope.
  if(flags&F.GeometryPending){complete=false;unboundedCount++;continue;}
  let physical=world;
  if(flags&F.WindAnimated){
   if(windMaxDisplacement===undefined||!Number.isFinite(windMaxDisplacement)||windMaxDisplacement<0||windMaxDisplacement>16){complete=false;unboundedCount++;continue;}
   const pad=windMaxDisplacement*1.000002;
   physical={min:world.min.map(v=>v-pad-Math.abs(v)*2**-20) as unknown as SecondaryOpticalBox["min"],
    max:world.max.map(v=>v+pad+Math.abs(v)*2**-20) as unknown as SecondaryOpticalBox["max"]};
  }
  const actual=Object.freeze({...physical,ordinal:i,reason});allBoxes.push(actual);if(reason)boxes.push(actual);
 }
 return Object.freeze({active:candidateCount!==0,complete,boxes:Object.freeze(boxes),candidateCount,unboundedCount,allBoxes:Object.freeze(allBoxes)});
}
export function currentBroadUncertainBounds(runtime:GpuRenderWorldRuntime,scene:GpuScene,dynamicMask?:Uint32Array,missingAssets?:ReadonlySet<string>,windMaxDisplacement?:number):GiBroadUncertainBounds{
 const domain=scene.domain(runtime.instanceHandle),records=scene.geometryTraversalRecords(runtime.instanceHandle);
 return collectBroadUncertainBounds(records,domain.count,geometry=>runtime.virtualGeometry?.certifiedRenderBounds?.(geometry),dynamicMask,missingAssets,windMaxDisplacement);
}
