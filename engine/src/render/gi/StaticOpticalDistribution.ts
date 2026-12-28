import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { SecondaryEnvironmentSource } from "./SecondaryTransport.js";

export type StaticOpticalDistributionKey=readonly (object|string|number)[];
/** A private distribution witness, not a proof that a finite estimated mean is
 * an exact current path. Sampling endpoints are NOT its identity. This narrow
 * initial domain excludes all unresolved/time-varying unqualified producers. */
export function staticOpticalDistributionKey(input:{
  world:WorldSceneQuerySnapshot;lights:GPULightCollection;sourceCurrent:boolean;
  environmentSource?:SecondaryEnvironmentSource;authoredEnvironment?:GPUTextureView|null;
  directEnvironment?:boolean;physical?:object|null;hasCache:boolean;hasMedium:boolean;
  width:number;height:number;projection:ArrayLike<number>;camera:ArrayLike<number>;
  visibilityEnabled:boolean;extra?:StaticOpticalDistributionKey;
}):StaticOpticalDistributionKey|null{
 const {world,lights,projection,camera}=input,q=world.query,active=world.fullMaterials,m=active?.materials;
 if(!input.sourceCurrent||!world.ready||!world.epochsConsistent||!q||!active||!m||
   input.hasCache||input.hasMedium||input.directEnvironment||input.physical||
   (input.environmentSource!=="authored"&&input.environmentSource!=="none")||
   q.hasWindGeometry||q.hasMissingSubtrees||q.hasAlphaTestedGeometry||m.virtual||m.secondaryVirtual||
   projection.length!==16||camera.length!==3||!Array.from(projection).every(Number.isFinite)||!Array.from(camera).every(Number.isFinite))return null;
 const e=world.epochs;
 return [input.width,input.height,...Array.from(projection),...Array.from(camera),world.owner,
   e.leaseSerial,e.geometryRevision,e.addressEpoch,e.opticsIdentity,e.opticsRevision,e.opticsEpoch,e.ommSerial,
   active.identity,active.revision,active.contentRevision,lights,lights.publicationRevision,
   lights.authoredIbl.publicationRevision,input.authoredEnvironment??"",input.environmentSource,
   Number(input.visibilityEnabled),...(input.extra??[])];
}
export function sameStaticOpticalDistribution(a:StaticOpticalDistributionKey|null,b:StaticOpticalDistributionKey|null):boolean{
 return a!==null&&b!==null&&a.length===b.length&&a.every((v,i)=>v===b[i]);
}
