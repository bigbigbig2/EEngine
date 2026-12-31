import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE as STRIDE} from "../../gpu/GpuInstanceAbi.js";
import type {GpuScene} from "../../gpu/GpuScene.js";
import type {GpuRenderWorldRuntime} from "../../gpu/GpuRenderWorld.js";

export type SecondaryOpticalKind="none"|"thin"|"solid"|"boundary"|"unknown";
/** Source's actual f32 optical declaration, not local sampled thickness. A positive
 * glTF scalar declares a volume even when its approximate thickness texel is zero.
 * Authenticated Blender delta is always a real interface. */
export function classifySecondaryOpticalSource(optics:Readonly<{transmission?:number;minSlabThicknessM:number}>|undefined,authoredDelta=false):SecondaryOpticalKind{
  if(!optics)return "none";const t=Math.fround(optics.transmission??0),d=Math.fround(optics.minSlabThicknessM);
  return !Number.isFinite(t)||t<0||t>1||!Number.isFinite(d)||d<0?"unknown":t===0?"boundary":authoredDelta||d>0?"solid":"thin";
}
type Vec=readonly[number,number,number];
export interface SecondaryOpticalBox {readonly min:Vec;readonly max:Vec;readonly isThin?:boolean}
/** Authenticated current RGB, roughness, T, thickness, and real vertex-color mode. */
export type SecondaryUniformInterface=readonly[number,number,number,number,number,number,number]; // actual RGB, perceptual roughness, transmission, thickness, requires-white-color
export interface SecondaryUniformSolid {
 readonly boxIndex:number;readonly ordinal:number;readonly material:number;readonly product:number;readonly generation:number;readonly reference:number;
 readonly optics:readonly[number,number,number,number];
 readonly surface?:SecondaryUniformInterface;
 readonly affine?:readonly number[];
 readonly mirror?:boolean;
}
export interface SecondarySolidSource {
 readonly boxIndex:number;readonly ordinal:number;readonly material:number;readonly product:number;readonly generation:number;
 readonly castsShadow:boolean;
}
export interface SecondaryMediumBounds {
  readonly complete:boolean;
  readonly boxes:readonly SecondaryOpticalBox[];
  readonly uniformSolids?:readonly SecondaryUniformSolid[];
  /** Actual resident solid geometry identity, independent of uniform optical closure proof. */
  readonly solidSources?:readonly SecondarySolidSource[];
  /** All transparent first-hit boundaries, including genuinely thin sheets. */
  readonly boundary?:Readonly<{complete:boolean;boxes:readonly SecondaryOpticalBox[];candidateCount:number}>;
  readonly source?:Readonly<{rows:number;transmittingResident:number;thin:number;solid:number;pending:number;uncertified:number}>;
}
const MAX_F32=3.4028234663852886e38;
const ROUND=2**-20,TINY=8*2**-126; // conservative gamma bound including f32 vertex affine, cancellation and final representation
/** Exact physical source local bound -> world bound; no camera, visibility or mesh-node proxy. */
export function secondaryOpticalWorldBox(box:readonly number[],a:readonly number[]):SecondaryOpticalBox|null{
  if(box.length!==6||a.length!==12||![...box,...a].every(Number.isFinite)||box.slice(0,3).some((x,j)=>x>box[j+3]!))return null;
  const lo=[0,0,0],hi=[0,0,0];
  for(let i=0;i<3;i++){
    const tr=a[3+4*i]!,terms=[a[i]!,a[4+i]!,a[8+i]!];
    let mn=tr,mx=tr,abs=Math.abs(tr);
    for(let j=0;j<3;j++){const x=terms[j]!*box[j]!,y=terms[j]!*box[j+3]!;mn+=Math.min(x,y);mx+=Math.max(x,y);abs+=Math.max(Math.abs(x),Math.abs(y));}
    if(!Number.isFinite(abs)||abs>MAX_F32/4)return null;
    // IEEE f32 products/sums certified against full signed absolute term bound, not world-position magnitude (cancellation safe).
    const pad=ROUND*abs+TINY;lo[i]=Math.fround(mn-pad);hi[i]=Math.fround(mx+pad);
  }
  return Object.freeze({min:Object.freeze(lo) as unknown as Vec,max:Object.freeze(hi) as unknown as Vec});
}
/** Input is the actual transaction's dense CPU record bytes, not Mesh node enumeration.
 * Read all active rows including GeometryPending; a pending solid can never certify vacuum.
 * Native optics classify thin sheets independently of raster demand. */
export function collectSecondaryMediumBounds(records:DataView,count:number,slots:ReadonlyMap<number,SecondaryOpticalKind>,certified:(geometry:number)=>readonly number[]|undefined,expectedResident?:number,uniform?:ReadonlyMap<number,readonly[number,number,number,number]>,surfaces?:ReadonlyMap<number,SecondaryUniformInterface>):SecondaryMediumBounds{
  let complete=true,boundaryComplete=true,transmittingResident=0,thin=0,solid=0,pending=0,uncertified=0,candidateCount=0;
  const boxes:SecondaryOpticalBox[]=[],boundary:SecondaryOpticalBox[]=[],uniformSolids:SecondaryUniformSolid[]=[],solidSources:SecondarySolidSource[]=[];
  if(!Number.isSafeInteger(count)||count<0||records.byteLength<count*STRIDE){complete=false;boundaryComplete=false;count=0;}
  for(let i=0;i<count;i++){
    const o=i*STRIDE,flags=records.getUint32(o+O.flags,true);if((flags&F.Active)===0)continue;
    const slot=records.getUint32(o+O.material_handle,true),kind=slots.get(slot);
    if(kind===undefined||kind==="unknown"){complete=false;boundaryComplete=false;continue;}
    if((flags&F.Transparent)===0){if(kind!=="none"){complete=false;boundaryComplete=false;}continue;}
    if(kind==="none"){complete=false;boundaryComplete=false;continue;}
    candidateCount++;
    const missing=(flags&F.GeometryPending)!==0;
    if(kind==="thin"||kind==="solid"){if(!missing)transmittingResident++;if(kind==="thin")thin++;else solid++;}
    if(missing)pending++;
    // Out-of-frustum sources still count. True wind, impostor/proxy, pending or uncertified virtual geometry cannot prove exterior.
    let world:SecondaryOpticalBox|null=null;
    let solidAffine:readonly number[]|undefined;
    if(!missing&&(flags&(F.WindAnimated|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor))===0){
      const object=(flags&F.VirtualGeometry)!==0?certified(records.getUint32(o+O.geometry_record_index,true)):
        [...Array.from({length:3},(_,j)=>records.getFloat32(o+O.bounds_min+j*4,true)),...Array.from({length:3},(_,j)=>records.getFloat32(o+O.bounds_max+j*4,true))];
      const affine=Array.from({length:12},(_,j)=>records.getFloat32(o+O.current_affine+j*4,true));
      if(object){world=secondaryOpticalWorldBox(object,affine);if(world)solidAffine=Object.freeze(affine);}
    }
    if(!world){uncertified++;boundaryComplete=false;if(kind==="solid")complete=false;continue;}
    boundary.push(kind==="thin"?Object.freeze({min:world.min,max:world.max,isThin:true}):world);if(kind==="solid"){
      const boxIndex=boxes.length;boxes.push(world);
      solidSources.push(Object.freeze({boxIndex,ordinal:i,material:slot,product:records.getUint32(o+O.product_table_slot,true),
        generation:records.getUint32(o+O.geometry_generation,true),castsShadow:(flags&F.CastsShadow)!==0}));
      const optics=uniform?.get(slot);
      if(optics&&(flags&F.VirtualGeometry)!==0&&(flags&F.AlphaTested)===0)uniformSolids.push(Object.freeze({
        boxIndex,ordinal:i,material:slot,product:records.getUint32(o+O.product_table_slot,true),
        generation:records.getUint32(o+O.geometry_generation,true),reference:records.getUint32(o+O.geometry_record_index,true),optics,surface:surfaces?.get(slot),
        affine:solidAffine,mirror:(flags&F.MirrorHandedness)!==0}));
    }
  }
  if(expectedResident!==undefined&&expectedResident!==transmittingResident){complete=false;boundaryComplete=false;}
  return Object.freeze({complete,boxes:Object.freeze(boxes),solidSources:Object.freeze(solidSources),...(uniform?{uniformSolids:Object.freeze(uniformSolids)}:{}),boundary:Object.freeze({complete:boundaryComplete,boxes:Object.freeze(boundary),candidateCount}),source:Object.freeze({rows:count,transmittingResident,thin,solid,pending,uncertified})});
}
export function currentSecondaryMediumBounds(runtime:GpuRenderWorldRuntime,scene:GpuScene):SecondaryMediumBounds{
  const slots=runtime.nativeMaterials?.secondaryOpticalSlots;
  if(!slots)return {complete:false,boxes:[],boundary:{complete:false,boxes:[],candidateCount:0}};
  // No actual optical Native source => no scan, allocation or geometry work.
  if(![...slots.values()].some(k=>k!=="none")&&runtime.transparentInstanceCount===0&&runtime.refractiveInstanceCount===0)
    return {complete:true,boxes:[],boundary:{complete:true,boxes:[],candidateCount:0},source:{rows:0,transmittingResident:0,thin:0,solid:0,pending:0,uncertified:0}};
  const domain=scene.domain(runtime.instanceHandle),records=scene.geometryTraversalRecords(runtime.instanceHandle);
  return collectSecondaryMediumBounds(records,domain.count,slots,geometry=>runtime.virtualGeometry?.certifiedRenderBounds?.(geometry),runtime.refractiveInstanceCount,runtime.nativeMaterials?.secondaryUniformMediumSlots??undefined,runtime.nativeMaterials?.secondaryUniformInterfaceSlots??undefined);
}
