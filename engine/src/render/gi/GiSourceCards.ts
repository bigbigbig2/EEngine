import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE as STRIDE} from '../../gpu/GpuInstanceAbi.js';
import {GI_COARSE_SURFACE_ATLAS,GI_SOURCE_CARD_DESCRIPTOR_WORDS} from '../../shaders/gi/gi_surface_attachment.js';

/** Ordinary field's one source-local surface-card region. The region is a
 * bounded sparse 2D chart address space over actual source-local metres,
 * including physical plane coordinate; never an exact barycentric-hit cache.
 * There is no world-ring collision between different source instances. */
const REJECT=F.Transparent|F.WindAnimated|F.AlphaTested|F.GeometryPending|F.Unlit|F.MotionInvalid|F.MotionNonIdentity|F.DynamicShadowCaster|F.AuthoredSourceHeight;
const MIN=32,MAX=GI_COARSE_SURFACE_ATLAS.slots;
const pow2=(x:number)=>2**Math.floor(Math.log2(Math.max(1,x)));
const ceil2=(x:number)=>2**Math.ceil(Math.log2(Math.max(1,x)));
interface Description{ordinal:number;product:number;generation:number;metric:Float32Array;desired:number;area:number;lifetime:number;material:number}
export interface GiSourceCardBlock {readonly base:number;readonly slots:number;readonly words:Uint32Array;readonly lifetime:number;readonly material:number;readonly cut:Uint32Array}
export interface GiSourceCardPlan {readonly words:Uint32Array;readonly blocks:ReadonlyMap<number,GiSourceCardBlock>;readonly changed:readonly {base:number;slots:number}[];readonly eligible:number;readonly allocated:number;readonly unsupported:number}
const equal=(a:Uint32Array,b:Uint32Array)=>a.length===b.length&&a.every((x,i)=>x===b[i]);
export function giSourceCardDirectoryCapacity(sourceCount:number):number{return Math.max(32,ceil2(Math.max(1,sourceCount)*2));}
// Actual GPU source records and certified local asset AABB; current rigid
// orthogonal scaled affine. Shear/nonfinite/unknown geometry retains exact
// source transport, never borrowed radiance. Normal transforms are true for
// the same metric (unit world axes), including reflected handedness.
function describe(records:DataView,ordinal:number,bounds:(record:number)=>readonly number[]|undefined,clusters:number):Description|null{
 const o=ordinal*STRIDE;const flags=records.getUint32(o+O.flags,true);if((flags&(F.Active|F.VirtualGeometry))!==(F.Active|F.VirtualGeometry)||(flags&REJECT)!==0)return null;
 const box=bounds(records.getUint32(o+O.geometry_record_index,true));
 const localBound=box&&box.length===6&&box.every(Number.isFinite)&&[0,1,2].every(k=>box[k]!<=box[k+3]!);
 const a=Array.from({length:12},(_,k)=>records.getFloat32(o+O.current_affine+k*4,true));if(!a.every(Number.isFinite))return null;
 const columns=[a.slice(0,3),a.slice(4,7),a.slice(8,11)],scale=columns.map(c=>Math.hypot(...c));
 if(scale.some(x=>!(x>1e-8&&x<1e8)))return null;
 const unit=columns.map((c,i)=>c.map(x=>x/scale[i]!));const dot=(x:number[],y:number[])=>x.reduce((v,z,i)=>v+z*y[i]!,0);
 if([[0,1],[0,2],[1,2]].some(([i,j])=>Math.abs(dot(unit[i!]!,unit[j!]!))>2e-5))return null;
 const translate=[a[3]!,a[7]!,a[11]!],metric=Float32Array.from(unit.flatMap(u=>[...u,-dot(u,translate)]));if(!metric.every(Number.isFinite))return null;
 // Bounds estimate allocation only, never certify a hit or visibility.
 // A source with actual current exact rows but no unique render-bound
 // certificate remains usable: its frozen record or cluster count sizes
 // the region. All stored support comes from actual query geometry.
 const span=localBound?scale.map((x,i)=>x*Math.max(0,box![i+3]!-box![i]!)):[0,1,2].map(k=>Math.max(0,records.getFloat32(o+O.bounds_max+k*4,true)-records.getFloat32(o+O.bounds_min+k*4,true)));
 const rawArea=2*(span[0]!*span[1]!+span[1]!*span[2]!+span[2]!*span[0]!);const area=Number.isFinite(rawArea)?rawArea:0;
 // Real surface extent plus retained geometric complexity, not per-hit count.
 // The free-tail allocation targets <=50% load with hierarchical headroom;
 // larger-than-budget domains degrade only allocation, not physical support.
 const desired=Math.min(pow2(MAX),ceil2(Math.max(MIN,area/(GI_COARSE_SURFACE_ATLAS.baseSize**2)*3,clusters*16)));
 return {ordinal,product:records.getUint32(o+O.product_table_slot,true),generation:records.getUint32(o+O.geometry_generation,true),metric,desired,area,lifetime:records.getUint32(o+O.instance_lifetime_generation,true),material:records.getUint32(o+O.material_handle,true)};
}
export function planGiSourceCards(records:DataView,count:number,capacity:number,bounds:(record:number)=>readonly number[]|undefined,geometryKeys:Uint32Array,rows:Uint32Array,prior?:GiSourceCardPlan,dynamicMask?:Uint32Array):GiSourceCardPlan{
 const cutLists=new Map<string,number[]>();
 for(let i=0;i<rows.length;i+=8){
  if(rows[i+6]!<1||rows[i+6]!>128||rows[i+4]===0xffffffff||rows[i+7]===0xffffffff)continue;
  const k=[rows[i],rows[i+1],rows[i+3]].join(':');let xs=cutLists.get(k);if(!xs){xs=[];cutLists.set(k,xs);}
  // Stable actual cluster/triangle membership only; ephemeral query-buffer
  // addresses can move when an unrelated source is appended.
  xs.push(rows[i+2]!,rows[i+6]!);
 }
 const byAsset=new Map([...cutLists].map(([k,x])=>[k,Uint32Array.from(x)]));
 const eligible:(Description&{cut:Uint32Array})[]=[];
 for(let i=0;i<Math.min(count,capacity,Math.floor(records.byteLength/STRIDE),Math.floor(geometryKeys.length/3));i++){
  if(dynamicMask&&((dynamicMask[i>>>5]??0)&(1<<(i&31)))!==0)continue;
  const at=i*STRIDE;const keys=[geometryKeys[i*3]!,geometryKeys[i*3+1]!,geometryKeys[i*3+2]!];
  if(!keys[0]||!keys[1]||records.getUint32(at+O.product_table_slot,true)!==keys[0]||records.getUint32(at+O.geometry_generation,true)!==keys[1]||records.getUint32(at+O.geometry_record_index,true)!==keys[2])continue;
  const cut=byAsset.get(keys.join(':'));if(!cut)continue;
  const d=describe(records,i,bounds,cut.length/2);if(d)eligible.push({...d,cut});
 }
 const want=eligible.reduce((n,d)=>n+d.desired,0),ratio=Math.min(1,MAX/Math.max(1,want));
 const blocks=new Map<number,GiSourceCardBlock>(),occupied:{base:number;slots:number}[]=[],changed:{base:number;slots:number}[]=[];
 // Retain actual established regions when their source survives. New scene
 // topology cannot renumber or erase unrelated source chart rows.
 const specs=new Map(eligible.map(d=>[d.ordinal,d]));for(const [i,b] of prior?.blocks??[]){if(!specs.has(i)){changed.push({base:b.base,slots:b.slots});continue;}occupied.push({base:b.base,slots:b.slots});}
 const ranges:{base:number;slots:number}[]=[];let next=0;
 for(const x of occupied.sort((a,b)=>a.base-b.base)){if(x.base>next)ranges.push({base:next,slots:x.base-next});next=Math.max(next,x.base+x.slots);}
 if(next<MAX)ranges.push({base:next,slots:MAX-next});
 const alloc=(desired:number):{base:number;slots:number}|null=>{
  for(let n=desired;n>=MIN;n>>=1){const i=ranges.findIndex(r=>r.slots>=n);if(i<0)continue;
   const free=ranges[i]!,r={base:free.base,slots:n};free.base+=n;free.slots-=n;if(!free.slots)ranges.splice(i,1);return r;
  }return null;
 };
 const descriptors=new Uint32Array(capacity*GI_SOURCE_CARD_DESCRIPTOR_WORDS);let allocated=0;
 for(const d of eligible){const old=prior?.blocks.get(d.ordinal);const size=Math.max(MIN,pow2(d.desired*ratio));const block=old?{base:old.base,slots:old.slots}:alloc(size);if(!block)continue;
  const words=new Uint32Array(GI_SOURCE_CARD_DESCRIPTOR_WORDS);words.set([block.base,block.slots-1,d.product,d.generation]);new Float32Array(words.buffer).set(d.metric,4);
  if(!old||!equal(old.words,words)||old.lifetime!==d.lifetime||old.material!==d.material||!equal(old.cut,d.cut))changed.push(block);
  blocks.set(d.ordinal,{...block,words,lifetime:d.lifetime,material:d.material,cut:d.cut});descriptors.set(words,d.ordinal*GI_SOURCE_CARD_DESCRIPTOR_WORDS);allocated+=block.slots;
 }
 return {words:descriptors,blocks,changed,eligible:eligible.length,allocated,unsupported:eligible.length-blocks.size+Math.max(0,count-capacity)};
}
