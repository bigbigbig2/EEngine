import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryQueryInstanceSnapshot } from "../../gpu/GeometryQueryInstanceSnapshot.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";

/** Geometric path reuse never qualifies previous radiance or per-ray completeness.
 * Alpha and partially resident scenes require actual fully resolved path segments;
 * unchanged coverage and address publication only qualify the source journal.
 * This stamp describes
 * only the actual represented geometry, material/visibility and source epochs. */
export interface OpticalGeometryPublication {
  readonly source:GeometryQueryInstanceSnapshot;
  readonly lease:number;
  readonly revision:number;
  readonly address:number;
  readonly opticsIdentity:number;
  readonly opticsRevision:number;
  readonly opticsEpoch:number;
  readonly omm:number;
  readonly materialsIdentity:number;
  readonly materialsRevision:number;
  readonly materialsContent:number;
  readonly alphaCoverageIdentity:number;
  readonly alphaCoverageRevision:number;
  readonly unresolvedGeometryPresent:boolean;
}
export type OpticalReplayBox=readonly[number,number,number,number,number,number];
export interface OpticalGeometryDelta {
  readonly priorRevision:number;
  readonly currentRevision:number;
  readonly boxes:readonly OpticalReplayBox[];
  /** Header [actual boxes, complete, prior geometry revision, current revision];
   * followed by two vec4f for each conservative union of old/new bounds. */
  readonly packed:Uint32Array;
}
export function opticalGeometryPublication(world:WorldSceneQuerySnapshot):OpticalGeometryPublication|null {
  const g=world.generation,q=world.query,m=world.fullMaterials,e=world.epochs,c=world.coverageMaterials;
  if(!world.ready||!world.epochsConsistent||!g||!q||!m||!m.materials.secondaryExact||
    q.hasWindGeometry||m.materials.virtual||m.materials.secondaryVirtual||
    (q.hasAlphaTestedGeometry&&(!c||c.materials.virtual||c.materials.secondaryVirtual))||
    !Number.isSafeInteger(e.geometryRevision)||e.geometryRevision<0||e.geometryRevision>0xffffffff||
    g.source.currentContentRevision!==e.geometryRevision)return null;
  return {source:g.source,lease:e.leaseSerial,revision:e.geometryRevision,address:e.addressEpoch,
    opticsIdentity:e.opticsIdentity,opticsRevision:e.opticsRevision,opticsEpoch:e.opticsEpoch,omm:e.ommSerial,
    materialsIdentity:m.identity,materialsRevision:m.revision,materialsContent:m.contentRevision,
    alphaCoverageIdentity:q.hasAlphaTestedGeometry?c!.identity:-1,alphaCoverageRevision:q.hasAlphaTestedGeometry?c!.revision:-1,
    unresolvedGeometryPresent:q.hasMissingSubtrees};
}
function finiteBox(v:OpticalReplayBox|null):v is OpticalReplayBox {
  return v!==null&&v.length===6&&v.every(x=>Number.isFinite(x)&&Math.abs(x)<=1e18)&&v[0]<=v[3]&&v[1]<=v[4]&&v[2]<=v[5];
}
function sameRepresentation(a:OpticalGeometryPublication,b:OpticalGeometryPublication):boolean {
  return a.source===b.source&&a.lease===b.lease&&a.address===b.address&&a.opticsIdentity===b.opticsIdentity&&
    a.opticsRevision===b.opticsRevision&&a.opticsEpoch===b.opticsEpoch&&a.omm===b.omm&&
    a.materialsIdentity===b.materialsIdentity&&a.materialsRevision===b.materialsRevision&&a.materialsContent===b.materialsContent&&
    a.alphaCoverageIdentity===b.alphaCoverageIdentity&&a.alphaCoverageRevision===b.alphaCoverageRevision&&a.unresolvedGeometryPresent===b.unresolvedGeometryPresent;
}
/** Snapshot-bound CPU truth. Incomplete/structural/unknown change is not an
 * empty journal. No filtering out offscreen transforms; all accepted events
 * include both published endpoint bounds, with outward rounding. */
export function opticalGeometryDelta(prior:OpticalGeometryPublication|null,current:OpticalGeometryPublication|null,command:GPUCommandContext):OpticalGeometryDelta|null {
  if(!prior||!current||!sameRepresentation(prior,current)||current.revision<prior.revision)return null;
  const journal=current.source.opticalChangesSince(prior.revision,command);
  if(!journal||journal.kind!=="ok"||journal.fromRevision!==prior.revision||journal.toRevision!==current.revision)return null;
  const revisions=new Set<number>(),boxes:OpticalReplayBox[]=[];
  for(const e of journal.entries){
    if(!Number.isSafeInteger(e.revision)||e.revision<=prior.revision||e.revision>current.revision||e.kind!=="transform"||
      !finiteBox(e.oldWorldAabb)||!finiteBox(e.newWorldAabb))return null;
    revisions.add(e.revision);
    const a=e.oldWorldAabb,b=e.newWorldAabb;
    // Source GPU AABBs are f32. Store strict outward rounded union; conservative
    // expansion includes arithmetic uncertainty of intersection tests.
    const pad=(x:number,y:number)=>Math.max(1e-4,Math.max(Math.abs(x),Math.abs(y))*2**-19);
    const out=[0,1,2,3,4,5].map(i=>i<3?Math.fround(Math.min(a[i]!,b[i]!)-pad(a[i]!,b[i]!)):Math.fround(Math.max(a[i]!,b[i]!)+pad(a[i]!,b[i]!))) as unknown as OpticalReplayBox;
    if(!finiteBox(out))return null;
    boxes.push(out);
  }
  if(revisions.size!==current.revision-prior.revision)return null;
  const packed=new Uint32Array(4+boxes.length*8),f=new Float32Array(packed.buffer);
  packed.set([boxes.length,1,prior.revision,current.revision]);
  for(let i=0;i<boxes.length;i++){const b=boxes[i]!,j=4+i*8;f.set(b.slice(0,3),j);f.set(b.slice(3,6),j+4);}
  return {priorRevision:prior.revision,currentRevision:current.revision,boxes,packed};
}
/** Simple CPU oracle for the same conservative AABB separation in WGSL. It
 * certifies only supplied complete support. This never qualifies RGB. */
export function opticalReplayGeometryDisjoint(support:OpticalReplayBox|null,delta:OpticalGeometryDelta|null):boolean {
  if(!finiteBox(support)||!delta)return false;
  return delta.boxes.every(b=>support[3]<b[0]||support[4]<b[1]||support[5]<b[2]||support[0]>b[3]||support[1]>b[4]||support[2]>b[5]);
}
