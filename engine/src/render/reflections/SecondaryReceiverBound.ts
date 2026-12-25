import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE} from "../../gpu/GpuInstanceAbi.js";
import type {GpuRenderWorldRuntime} from "../../gpu/GpuRenderWorld.js";
import type {GpuScene} from "../../gpu/GpuScene.js";
import type {SssrCapacity} from "./SssrAbi.js";

export interface SecondaryReceiverBound {
  readonly upper:number;
  readonly reason:string;
  readonly coatInstances:number;
  readonly materialRevision:number;
  readonly frameIndex:number;
  readonly instanceRevision:number;
}
const round=2**-20; // > gamma(7) for f32 mul/add; uniform absolute error over the entire local AABB.
const tiny=8*2**-126;
const maxF32=3.4028234663852886e38;
type Rect=readonly [number,number,number,number];
/** Project a convex local box through the actual two-step world/clip shader arithmetic.
 * Linear-fractional extrema occur at corners when the whole w interval is positive.
 * A common homogeneous clip-plane rejection is permitted even behind/near the eye.
 * Otherwise near/far crossing, nonfinite, overflow, uncertain divide => whole view.
 */
export function conservativeSecondaryTileRect(box:readonly number[],affine:readonly number[],vp:ArrayLike<number>,c:SssrCapacity):Rect|"empty"|"unknown"{
  if(box.length!==6||affine.length!==12||vp.length!==16||![...box,...affine,...Array.from(vp)].every(Number.isFinite))return"unknown";
  const a=box.slice(0,3).map((x,i)=>Math.max(Math.abs(x),Math.abs(box[i+3]!)));
  if(box.slice(0,3).some((x,i)=>x>box[i+3]!))return"unknown";
  const worldAbs=[0,1,2].map(i=>Math.abs(affine[i]!)*a[0]!+Math.abs(affine[4+i]!)*a[1]!+Math.abs(affine[8+i]!)*a[2]!+Math.abs(affine[3+i*4]!));
  // Compact affine columns each store their own translated output component in .w.
  const worldError=worldAbs.map(x=>round*x+tiny);
  const clipAbs:number[]=[];
  const clipError=[0,1,2,3].map(i=>{
    const m=[Math.abs(vp[i]!),Math.abs(vp[4+i]!),Math.abs(vp[8+i]!)];
    const bound=m.reduce((s,x,j)=>s+x*(worldAbs[j]!+worldError[j]!),Math.abs(vp[12+i]!));
    clipAbs.push(bound);
    return round*bound+tiny+m.reduce((s,x,j)=>s+x*worldError[j]!,0);
  });
  if(worldAbs.some(x=>!Number.isFinite(x)||x>maxF32/4)||clipAbs.some(e=>!Number.isFinite(e)||e>maxF32/4)||clipError.some(e=>!Number.isFinite(e)||e>maxF32/4))return"unknown";
  const corners:number[][]=[];
  for(let n=0;n<8;n++){
    const local=[box[n&1?3:0]!,box[n&2?4:1]!,box[n&4?5:2]!];
    const world=[0,1,2].map(i=>affine[i]!*local[0]!+affine[4+i]!*local[1]!+affine[8+i]!*local[2]!+affine[3+i*4]!);
    const clip=[0,1,2,3].map(i=>vp[i]!*world[0]!+vp[4+i]!*world[1]!+vp[8+i]!*world[2]!+vp[12+i]!);
    if(clip.some(x=>!Number.isFinite(x)||Math.abs(x)>maxF32/4))return"unknown";
    corners.push(clip);
  }
  const planes=[[1,0,0,1],[-1,0,0,1],[0,1,0,1],[0,-1,0,1],[0,0,1,0],[0,0,-1,1]];
  // Reject only if every corner plus the common error bound fails one same clip plane.
  if(planes.some(p=>corners.every(v=>p.reduce((s,x,i)=>s+x*v[i]!+Math.abs(x)*clipError[i]!,0)<0)))return"empty";
  if(corners.some(v=>v[3]!-clipError[3]!<=1e-6||v[2]!-clipError[2]!<=0||v[3]!-v[2]!-clipError[3]!-clipError[2]!<=0))return"unknown";
  const xs:number[]=[],ys:number[]=[];
  for(const v of corners)for(const sign of [-1,1])for(const wsign of [-1,1]){
    const w=v[3]!+wsign*clipError[3]!;
    xs.push((v[0]!+sign*clipError[0]!)/w);
    ys.push((v[1]!+sign*clipError[1]!)/w);
  }
  if(![...xs,...ys].every(Number.isFinite))return"unknown";
  // Actual SW uses 24.8 fixed raster rounding, HW uses subpixel raster coverage.
  // Full-pixel guard includes both raster edge rounding and the f32 reciprocal/viewport math.
  const padX=2+round*c.width*Math.max(1,...xs.map(Math.abs)),padY=2+round*c.height*Math.max(1,...ys.map(Math.abs));
  const fullX0=(.5*Math.min(...xs)+.5)*c.width-padX,fullX1=(.5*Math.max(...xs)+.5)*c.width+padX;
  const fullY0=(.5-.5*Math.max(...ys))*c.height-padY,fullY1=(.5-.5*Math.min(...ys))*c.height+padY;
  if(fullX1<0||fullY1<0||fullX0>=c.width||fullY0>=c.height)return"empty";
  // Exact possible full-pixel representatives of each trace tile, including all interleaved subpixels.
  const sx=8*c.rate*(c.traceMode>=1?2:1),sy=8*c.rate*(c.traceMode===2?2:1);
  return [Math.max(0,Math.floor(fullX0/sx)),Math.max(0,Math.floor(fullY0/sy)),
    Math.min(c.traceTilesX-1,Math.floor(fullX1/sx)),Math.min(c.traceTilesY-1,Math.floor(fullY1/sy))];
}
export function boundSecondaryReceivers(runtime:GpuRenderWorldRuntime,scene:GpuScene|undefined,vp:ArrayLike<number>,c:SssrCapacity,extraGeometry:boolean,frameIndex:number,instanceRevision:number):SecondaryReceiverBound{
  const materials=runtime.nativeMaterials,revision=materials?.revision??0;
  let coatInstances=0;const result=(upper:number,reason:string):SecondaryReceiverBound=>({upper,reason,coatInstances,materialRevision:revision,frameIndex,instanceRevision});
  const slots=materials?.secondaryCoatSlots;
  const product=runtime.virtualGeometry;
  if(!scene||!slots||!product?.certifiedRenderBounds||extraGeometry||runtime.hasImpostors)return result(c.traceTiles,"unknown-material-or-extra-geometry");
  const records=scene.geometryTraversalRecords(runtime.instanceHandle);
  let sum=0;
  for(const member of scene.geometryTraversalMembers(runtime.instanceHandle)){
    const at=member.ordinal*GPU_INSTANCE_RECORD_STRIDE;
    if(at+GPU_INSTANCE_RECORD_STRIDE>records.byteLength)return result(c.traceTiles,"unknown-instance-record");
    const flags=records.getUint32(at+O.flags,true);
    if(!(flags&F.Active)||(flags&F.Transparent)||(flags&F.Unlit))continue;
    const slot=records.getUint32(at+O.material_handle,true),coat=slots.get(slot);
    if(coat===undefined)return result(c.traceTiles,"unknown-material-slot");
    if(!coat)continue;
    coatInstances++;
    if(flags&(F.WindAnimated|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor))return result(c.traceTiles,"unbounded-displacement-or-impostor");
    const geometry=records.getUint32(at+O.geometry_record_index,true),box=product.certifiedRenderBounds(geometry);
    if(!box)return result(c.traceTiles,"uncertified-current-product");
    const affine=Array.from({length:12},(_,j)=>records.getFloat32(at+O.current_affine+j*4,true));
    const rect=conservativeSecondaryTileRect(box,affine,vp,c);
    if(rect==="unknown")return result(c.traceTiles,"uncertain-clip-envelope");
    if(rect==="empty")continue;
    sum+=(rect[2]-rect[0]+1)*(rect[3]-rect[1]+1);
    if(sum>=c.traceTiles)return result(c.traceTiles,"saturated-view");
  }
  return result(sum,"current-certified-render-bounds");
}
