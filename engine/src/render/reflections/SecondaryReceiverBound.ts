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
  return conservativeSecondaryRasterRect(box,affine,vp,c.width,c.height,8*c.rate*(c.traceMode>=1?2:1),8*c.rate*(c.traceMode===2?2:1),c.traceTilesX,c.traceTilesY);
}
/** Exact same outward source-box proof at pixel granularity. */
function conservativeSecondaryRasterRect(box:readonly number[],affine:readonly number[],vp:ArrayLike<number>,width:number,height:number,sx:number,sy:number,gridX:number,gridY:number):Rect|"empty"|"unknown"{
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
  // Clip the 6 convex box faces against BOTH WebGPU depth half-spaces
  // (z + errZ >= 0 AND w - z + errW + errZ >= 0). This handles both standard-Z
  // (near: z = 0) and reversed-Z (near: w - z = 0, z = near > 0 => w >= near),
  // preventing floors/walls extending behind the eye from returning "unknown".
  const projected: number[][] = [];
  const faces: readonly (readonly [number, number, number, number])[] = [
    [0, 1, 3, 2],
    [4, 6, 7, 5],
    [0, 4, 5, 1],
    [2, 3, 7, 6],
    [0, 2, 6, 4],
    [1, 5, 7, 3]
  ];
  const clipHalfSpace = (poly: readonly number[][], dist: (v: readonly number[]) => number): number[][] => {
    const out: number[][] = [];
    const n = poly.length;
    if (n === 0) {
      return out;
    }
    for (let i = 0; i < n; i++) {
      const va = poly[i]!;
      const vb = poly[(i + 1) % n]!;
      const da = dist(va);
      const db = dist(vb);
      if (da >= 0) {
        out.push(va);
      }
      if ((da < 0 && db > 0) || (da > 0 && db < 0)) {
        const t = da / (da - db);
        out.push(va.map((x, k) => x + (vb[k]! - x) * t));
      }
    }
    return out;
  };
  const errZ = clipError[2]!;
  const errWZ = clipError[3]! + errZ;
  for (const face of faces) {
    let poly: number[][] = face.map((idx) => corners[idx]!);
    poly = clipHalfSpace(poly, (v) => v[2]! + errZ);
    poly = clipHalfSpace(poly, (v) => v[3]! - v[2]! + errWZ);
    for (const v of poly) {
      projected.push(v);
    }
  }
  // All-outside was already handled by the conservative common-plane test.
  if (projected.length === 0) return "unknown";
  const xs: number[] = [], ys: number[] = [];
  for (const v of projected) {
    const wLo = v[3]! - clipError[3]!, wHi = v[3]! + clipError[3]!;
    if (!(wLo > 0) || !Number.isFinite(wHi)) return "unknown";
    for (const sign of [-1, 1]) {
      xs.push((v[0]! + sign * clipError[0]!) / wLo, (v[0]! + sign * clipError[0]!) / wHi);
      ys.push((v[1]! + sign * clipError[1]!) / wLo, (v[1]! + sign * clipError[1]!) / wHi);
    }
  }
  if(![...xs,...ys].every(Number.isFinite))return"unknown";
  // Actual SW uses 24.8 fixed raster rounding, HW uses subpixel raster coverage.
  // Full-pixel guard includes both raster edge rounding and the f32 reciprocal/viewport math.
  const padX=2+round*width*Math.max(1,...xs.map(Math.abs)),padY=2+round*height*Math.max(1,...ys.map(Math.abs));
  const fullX0=(.5*Math.min(...xs)+.5)*width-padX,fullX1=(.5*Math.max(...xs)+.5)*width+padX;
  const fullY0=(.5-.5*Math.max(...ys))*height-padY,fullY1=(.5-.5*Math.min(...ys))*height+padY;
  if(fullX1<0||fullY1<0||fullX0>=width||fullY0>=height)return"empty";
  // Exact possible full-pixel representatives of each trace tile, including all interleaved subpixels.
  return [Math.max(0,Math.floor(fullX0/sx)),Math.max(0,Math.floor(fullY0/sy)),
    Math.min(gridX-1,Math.floor(fullX1/sx)),Math.min(gridY-1,Math.floor(fullY1/sy))];
}
export function boundSecondaryReceivers(runtime:GpuRenderWorldRuntime,scene:GpuScene|undefined,vp:ArrayLike<number>,c:SssrCapacity,extraGeometry:boolean,frameIndex:number,instanceRevision:number):SecondaryReceiverBound{
  const materials=runtime.nativeMaterials,revision=materials?.revision??0;
  let coatInstances=0;const result=(upper:number,reason:string):SecondaryReceiverBound=>({upper,reason,coatInstances,materialRevision:revision,frameIndex,instanceRevision});
  const slots=materials?.secondaryCoatSlots;
  const product=runtime.virtualGeometry;
  if(!scene||!slots||extraGeometry)return result(c.traceTiles,"unknown-material-or-extra-geometry");
  let anyCoatMaterialSlot = false;
  for (const hasCoat of slots.values()) {
    if (hasCoat) {
      anyCoatMaterialSlot = true;
      break;
    }
  }
  const records=scene.geometryTraversalRecords(runtime.instanceHandle);
  if (!anyCoatMaterialSlot) {
    for (const member of scene.geometryTraversalMembers(runtime.instanceHandle)) {
      const at = member.ordinal * GPU_INSTANCE_RECORD_STRIDE;
      if (at + GPU_INSTANCE_RECORD_STRIDE > records.byteLength) {
        return result(c.traceTiles, "unknown-instance-record");
      }
      const flags = records.getUint32(at + O.flags, true);
      if (!(flags & F.Active) || (flags & F.Transparent) || (flags & F.Unlit)) {
        continue;
      }
      const slot = records.getUint32(at + O.material_handle, true);
      if (slots.get(slot) === undefined) {
        return result(c.traceTiles, "unknown-material-slot");
      }
    }
    return result(0, "zero-coat-materials");
  }
  if(!product?.certifiedRenderBounds||runtime.hasImpostors)return result(c.traceTiles,"unknown-material-or-extra-geometry");
  const tileMaskWords = Math.ceil(c.traceTiles / 32);
  const coveredTileBits = tileMaskWords > 0 && tileMaskWords <= 4096 ? new Uint32Array(tileMaskWords) : null;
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
    if (coveredTileBits !== null) {
      for (let ty = rect[1]; ty <= rect[3]; ty++) {
        const rowBase = ty * c.traceTilesX;
        for (let tx = rect[0]; tx <= rect[2]; tx++) {
          const idx = rowBase + tx;
          const wIdx = idx >>> 5;
          const bit = (1 << (idx & 31)) >>> 0;
          if ((coveredTileBits[wIdx]! & bit) === 0) {
            coveredTileBits[wIdx] = (coveredTileBits[wIdx]! | bit) >>> 0;
            sum++;
          }
        }
      }
    } else {
      sum+=(rect[2]-rect[0]+1)*(rect[3]-rect[1]+1);
    }
    if(sum>=c.traceTiles)return result(c.traceTiles,"saturated-view");
  }
  return result(sum,"current-certified-render-bounds");
}

export interface PrimaryReflectionReceiverBound {
  readonly upper:number;readonly reason:string;readonly candidateInstances:number;readonly excludedRoughInstances:number;
  readonly materialRevision:number;readonly frameIndex:number;readonly instanceRevision:number;
}
/** RT1 uses a quadratic UNORM8 roughness codec. A whole code below the
 * mathematical floor covers f32 sqrt, AA roundoff and UNORM conversion.
 * Native zero-base-specular code decodes to roughness 1, never a lower value. */
export function nativeReflectionAlphaLowerBound(roughness:number):number{
  if(!(roughness>0)||!Number.isFinite(roughness))return 0;
  const q=Math.max(0,Math.floor(Math.sqrt(Math.min(1,roughness))*255)-1)/255;
  return Math.max(0,q**4-2**-20);
}
/** Current real source silhouette, not last-frame counters and not a clipping
 * heuristic. Every potential source maps to every interleaved primary trace
 * cell it can rasterize. All uncertainty goes back to the complete view. */
export function boundPrimaryReflectionReceivers(runtime:GpuRenderWorldRuntime,scene:GpuScene|undefined,vp:ArrayLike<number>,c:SssrCapacity,maxAlpha:number,extraGeometry:boolean,frameIndex:number,instanceRevision:number):PrimaryReflectionReceiverBound {
  const total=c.traceWidth*c.traceHeight,materials=runtime.nativeMaterials,revision=materials?.revision??0;
  let candidateInstances=0,excludedRoughInstances=0;
  const result=(upper:number,reason:string):PrimaryReflectionReceiverBound=>({upper,reason,candidateInstances,excludedRoughInstances,materialRevision:revision,frameIndex,instanceRevision});
  const slots=materials?.primaryReflectionRoughnessLowerSlots,product=runtime.virtualGeometry;
  if(!scene||!slots||extraGeometry||runtime.hasImpostors||!product?.certifiedRenderBounds)return result(total,"unknown-material-or-extra-geometry");
  const records=scene.geometryTraversalRecords(runtime.instanceHandle),rects:Rect[]=[];
  for(const member of scene.geometryTraversalMembers(runtime.instanceHandle)){
    const at=member.ordinal*GPU_INSTANCE_RECORD_STRIDE;
    if(at+GPU_INSTANCE_RECORD_STRIDE>records.byteLength)return result(total,"unknown-instance-record");
    const flags=records.getUint32(at+O.flags,true);
    if(!(flags&F.Active)||(flags&F.Transparent))continue;
    const rough=slots.get(records.getUint32(at+O.material_handle,true));
    if(rough===undefined)return result(total,"unknown-material-slot");
    if(nativeReflectionAlphaLowerBound(rough)>=maxAlpha){excludedRoughInstances++;continue;}
    candidateInstances++;
    if(flags&(F.WindAnimated|F.GeometryPending|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor))return result(total,"unbounded-displacement-or-impostor");
    const box=product.certifiedRenderBounds(records.getUint32(at+O.geometry_record_index,true));
    if(!box)return result(total,"uncertified-current-product");
    const affine=Array.from({length:12},(_,j)=>records.getFloat32(at+O.current_affine+j*4,true));
    const rect=conservativeSecondaryRasterRect(box,affine,vp,c.width,c.height,c.rate*(c.traceMode>=1?2:1),c.rate*(c.traceMode===2?2:1),c.traceWidth,c.traceHeight);
    if(rect==="unknown")return result(total,"uncertain-clip-envelope");if(rect!=="empty")rects.push(rect);
  }
  return result(Math.min(total,conservativeRasterUnionPixels(rects)),"current-certified-primary-render-bounds");
}

/** Count the union of inclusive raster rectangles without touching every pixel
 * or charging overlap to multiple receiver chunks. Every pixel whose true
 * raster winner can be a glass receiver is covered. */
export function conservativeRasterUnionPixels(rects:readonly Rect[]):number {
  const events: {y:number;index:number;enter:boolean}[]=[];
  for(let i=0;i<rects.length;i++){const r=rects[i]!;if(r[0]<=r[2]&&r[1]<=r[3])events.push({y:r[1],index:i,enter:true},{y:r[3]+1,index:i,enter:false});}
  events.sort((a,b)=>a.y-b.y);
  const active=new Set<number>();let area=0,previousY=events[0]?.y??0;
  for(let i=0;i<events.length;){
    const y=events[i]!.y;
    if(y>previousY&&active.size>0){
      const spans=[...active].map(j=>rects[j]!).sort((a,b)=>a[0]-b[0]);
      let start=spans[0]![0],end=spans[0]![2]+1,width=0;
      for(let k=1;k<spans.length;k++){const r=spans[k]!;if(r[0]>end){width+=end-start;start=r[0];end=r[2]+1;}else end=Math.max(end,r[2]+1);}
      area+=(width+end-start)*(y-previousY);
    }
    while(i<events.length&&events[i]!.y===y){const e=events[i++]!;if(e.enter)active.add(e.index);else active.delete(e.index);}
    previousY=y;
  }
  return area;
}
/** Conservative physical source capacity, distinct from actual GPU count.
 * Every active transparent source is included (not just a material-name or
 * transmission-factor proxy). Invalid, pending, WPO, extra geometry or
 * uncertain source identity yields no certificate and the existing explicit
 * overflow/pending admission path remains authoritative. */
export function boundGlassReceiverPixels(runtime:GpuRenderWorldRuntime,scene:GpuScene|null|undefined,vp:ArrayLike<number>,width:number,height:number,extraGeometry:boolean):number|null {
  if(!scene||extraGeometry||runtime.hasImpostors||!runtime.virtualGeometry?.certifiedRenderBounds)return null;
  const records=scene.geometryTraversalRecords(runtime.instanceHandle),rects:Rect[]=[];let transparent=0;
  for(const member of scene.geometryTraversalMembers(runtime.instanceHandle)){
    const at=member.ordinal*GPU_INSTANCE_RECORD_STRIDE;if(at+GPU_INSTANCE_RECORD_STRIDE>records.byteLength)return null;
    const flags=records.getUint32(at+O.flags,true);if(!(flags&F.Active)||!(flags&F.Transparent))continue;
    transparent++;
    if(flags&(F.WindAnimated|F.GeometryPending|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor))return null;
    const box=runtime.virtualGeometry.certifiedRenderBounds(records.getUint32(at+O.geometry_record_index,true));if(!box)return null;
    const affine=Array.from({length:12},(_,j)=>records.getFloat32(at+O.current_affine+j*4,true));
    const rect=conservativeSecondaryRasterRect(box,affine,vp,width,height,1,1,width,height);
    if(rect==="unknown")return null;if(rect!=="empty")rects.push(rect);
  }
  if(transparent!==runtime.transparentInstanceCount)return null;
  const n=conservativeRasterUnionPixels(rects);return Math.max(1,Math.min(width*height,n));
}
