import { AUTHORED_SKY_WORDS, type AuthoredDirectionalSky } from "../material/InternalAuthoredDirectionalSky.js";

/** Private immutable per-publication sparse ray material profile, keyed by the SAME
 * optics handle consumed by Core8. Not a new binding or public material ABI. */
export const AUTHORED_MATERIAL_PROFILE_WORDS = AUTHORED_SKY_WORDS + 1;
const profiles = new WeakMap<GPUBuffer,GPUBuffer>();
const deltaGlassOptics=new WeakSet<GPUBuffer>();
/** Same immutable actual Native optics publication; does not allocate or
 * modify another public material/instance ABI. */
export function markAuthoredDeltaGlassForOptics(optics:GPUBuffer):void{deltaGlassOptics.add(optics);}
export function hasAuthoredDeltaGlassForOptics(optics:GPUBuffer|null|undefined):boolean{return optics!=null&&deltaGlassOptics.has(optics);}
export function authoredMaterialProfileForOptics(optics:GPUBuffer|null|undefined):GPUBuffer|null {
  return optics === null || optics === undefined ? null : profiles.get(optics) ?? null;
}
export function packAuthoredMaterialProfiles(sources:readonly {materialSlot:number;authoredSky?:AuthoredDirectionalSky}[]):Uint32Array {
  const active=sources.filter(s=>s.authoredSky!==undefined);
  const data=new Uint32Array(active.length*AUTHORED_MATERIAL_PROFILE_WORDS),f=new Float32Array(data.buffer);
  const used=new Set<number>();
  for(const [i,s] of active.entries()){
    if(!Number.isSafeInteger(s.materialSlot)||s.materialSlot<0||s.materialSlot>=0xffffffff||
      used.has(s.materialSlot)||s.authoredSky!.words.length!==AUTHORED_SKY_WORDS)throw new Error("Invalid authored ray material profile identity");
    used.add(s.materialSlot);
    const b=i*AUTHORED_MATERIAL_PROFILE_WORDS;data[b]=s.materialSlot;f.set(s.authoredSky!.words,b+1);
  }
  return data;
}
/** Called only by the Native source publication constructing both immutable products. */
export function attachAuthoredMaterialProfile(optics:GPUBuffer,profile:GPUBuffer):void{
  if(profiles.has(optics)||profile.size===0||profile.size%(AUTHORED_MATERIAL_PROFILE_WORDS*4)!==0)
    throw new Error("Invalid authored ray material profile owner");
  profiles.set(optics,profile);
}
