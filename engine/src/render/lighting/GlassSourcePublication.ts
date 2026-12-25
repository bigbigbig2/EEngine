import {LIGHT_FLAG_AUTHORED_DIRECTIONAL,LIGHT_FLAG_SOURCE_SHADOW,type GPULightCollection,type PointLightRecord,type SpotLightRecord} from "../../gpu/LightDatabase.js";
import {GLASS_TRACE_RECORD_VEC4S} from "../../shaders/lighting/glass_trace_record.js";
import {AUTHORED_SKY_WORDS,type AuthoredDirectionalSky} from "../../material/InternalAuthoredDirectionalSky.js";
import {SOLID_GLASS_SOURCE_RECORD_VEC4S,SOLID_GLASS_SOURCE_FOOTER_MAGIC,SOLID_GLASS_SOURCE_BOUND,type SolidGlassPunctualLightInput} from "../../shaders/lighting/solid_glass_refraction.js";

/** Existing Glass trace buffer suffix; never a second storage binding. All
 * addresses/counts/identities are u32. Ordinary non-Glass scenes never call it. */
export const GLASS_SOURCE_RECORD_VEC4S=SOLID_GLASS_SOURCE_RECORD_VEC4S;
export const GLASS_SOURCE_FOOTER_MAGIC=SOLID_GLASS_SOURCE_FOOTER_MAGIC;
export const GLASS_SOURCE_BOUND_GEOMETRY=SOLID_GLASS_SOURCE_BOUND;
export const GLASS_SOURCE_NONE=0xffffffff;
export interface GlassSourceMaterial {readonly materialSlot:number;readonly authoredSky?:AuthoredDirectionalSky;}
type V=ArrayLike<number>;
interface Source {
 readonly id:number; readonly type:0|1|2|3;readonly position:V;readonly range:number;readonly color:V;readonly direction:V;
 readonly cosOuter:number;readonly penumbraCos:number;readonly radius:number;readonly smooth:number;readonly flags:number;
 readonly right?:V;readonly up?:V;readonly profile?:readonly number[];readonly profileKey?:string;
 readonly materialSlot?:number;readonly triangles?:readonly number[];
}
export interface GlassSourceDirectory {
 readonly words:Uint32Array;
 readonly count:number;
 /** Record word offsets that contain profile address relative to suffix. */
 readonly relativeProfileWords:readonly number[];
}
const ZERO=[0,0,0] as const;
function packRows(rows:readonly Source[]):GlassSourceDirectory {
 const profileOffsets=new Map<string,number>();const profiles:number[]=[];
 const relativeProfileWords:number[]=[];const records=rows.length*GLASS_SOURCE_RECORD_VEC4S*4;
 const profileAt=new Map<number,number>();
 for(const [i,r] of rows.entries())if(r.profile){
  if(!r.profileKey||r.profile.length!==AUTHORED_SKY_WORDS)throw new Error("Invalid Glass source profile publication");
  let at=profileOffsets.get(r.profileKey);if(at===undefined){at=(records+profiles.length)/4;profileOffsets.set(r.profileKey,at);profiles.push(...r.profile);while(profiles.length%4)profiles.push(0);}
  profileAt.set(i,at);
 }
 const words=new Uint32Array(records+profiles.length+4),f=new Float32Array(words.buffer);
 const f3=(at:number,v:V)=>{for(let i=0;i<3;i++)f[at+i]=v[i]!;};
 for(const [i,r] of rows.entries()){
  const at=i*GLASS_SOURCE_RECORD_VEC4S*4;f3(at,r.position);f[at+3]=r.range;f3(at+4,r.color);f[at+7]=r.type;f3(at+8,r.direction);
  if(r.type===2){const profile=profileAt.get(i);words[at+11]=profile??GLASS_SOURCE_NONE;if(profile!==undefined)relativeProfileWords.push(at+11);}else f[at+11]=r.cosOuter;
  // Actual Spot penumbraCos is the shared physical parameter, not an
  // inverse-width clamp. Shadow participation is the true source bit.
  f[at+12]=r.penumbraCos;f[at+13]=(r.flags&LIGHT_FLAG_SOURCE_SHADOW)!==0?1:0;f[at+14]=r.smooth;f[at+15]=r.radius;
  f3(at+16,r.right??ZERO);words[at+19]=r.id;f3(at+20,r.up??ZERO);words[at+23]=r.flags;
  words[at+24]=r.materialSlot??GLASS_SOURCE_NONE;words[at+25]=r.triangles?.[0]??GLASS_SOURCE_NONE;words[at+26]=r.triangles?.[1]??GLASS_SOURCE_NONE;words[at+27]=0;
 }
 f.set(profiles,records);return {words,count:rows.length,relativeProfileWords};
}
function punctual(id:number,type:0|1,r:PointLightRecord|SpotLightRecord):Source{
 const spot=type===1?r as SpotLightRecord:undefined;
 return {id,type,position:r.position,range:r.distance,color:r.color,direction:spot?.direction??ZERO,
  cosOuter:spot?.coneCos??-1,penumbraCos:spot?.penumbraCos??-1,radius:r.radius,smooth:r.quadratic_smooth,flags:r.flags};
}
/** The exact active IDs and values just published by the typed DB owner. No
 * camera ranking, range substitution, threshold or fixed candidate prefix. */
export function buildGlassSourceDirectory(owner:GPULightCollection,materials:readonly GlassSourceMaterial[]=[]):GlassSourceDirectory{
 const materialSlots=new Map<string,number>();
 for(const m of materials){const key=m.authoredSky?.sourceGeometryIdentity;if(!key)continue;if(materialSlots.has(key)&&materialSlots.get(key)!==m.materialSlot)throw new Error("Ambiguous Glass authored source material identity");materialSlots.set(key,m.materialSlot);}
 const rows:Source[]=[];
 for(const id of owner.activeLocalLightIds){const type=id>>>24,slot=id&0xffffff;
  if(type===0){const record=owner.pointLights.get(slot);if(!record)throw new Error("Missing actual Glass point source");rows.push(punctual(id,0,record));}
  else if(type===1){const record=owner.spotLights.get(slot);if(!record)throw new Error("Missing actual Glass spot source");rows.push(punctual(id,1,record));}
  else if(type===2){const r=owner.rectAreaLights.get(slot);if(!r)throw new Error("Missing actual Glass area source");
   const authored=(r.flags&LIGHT_FLAG_AUTHORED_DIRECTIONAL)!==0?owner.getPublishedAuthoredRect(slot):undefined;
   if((r.flags&LIGHT_FLAG_AUTHORED_DIRECTIONAL)!==0&&!authored)throw new Error("Missing actual Glass authored Rect profile");
   const binding=authored?.emitter.profile.sourceGeometryIdentity,tri=authored?.emitter.sourceTriangleIndices;
   if(binding&&tri&&tri.length!==2)throw new Error("Invalid actual Glass rectangle source triangle pair");
   const bound=Boolean(binding&&tri?.length===2),materialSlot=bound?materialSlots.get(binding!):undefined;
   rows.push({id,type:2,position:r.position,range:r.distance,color:r.color,direction:r.direction,cosOuter:0,penumbraCos:0,radius:0,smooth:r.quadratic_smooth,flags:r.flags|(bound?GLASS_SOURCE_BOUND_GEOMETRY:0),right:r.right_half,up:r.up_half,
    ...(authored?{profile:authored.words,profileKey:authored.emitter.profile.key}:{}),...(materialSlot!==undefined?{materialSlot}:{}),...(bound?{triangles:tri!}:{} )});
  }else throw new Error("Unknown active Glass light type");
 }
 // Actual separately authored non-environment Directional lights. Physical
 // Environment Sun is not a member of this SceneLights collection/table.
 for(let slot=0;slot<owner.directionalLights.count;slot++){const r=owner.directionalLights.get(slot);if(!r)throw new Error("Missing actual Glass directional source");if(!Array.from(r.color).some(v=>v>0))continue;
  rows.push({id:(0x03000000|slot)>>>0,type:3,position:ZERO,range:0,color:r.color,direction:r.direction,cosOuter:0,penumbraCos:0,radius:r.disk_radius,smooth:0,flags:r.flags});
 }
 return packRows(rows);
}
/** Compatibility direct callers of the old Glass pass input, no production
 * renderer path uses this list. Even here the storage directory is untruncated. */
export function buildLegacyGlassSourceDirectory(lights:readonly SolidGlassPunctualLightInput[]):GlassSourceDirectory {
 return packRows(lights.map<Source>((l,id)=>({id,type:l.isSpot?1:0,position:l.position,range:l.range,color:l.colorIntensity,direction:l.direction,
  cosOuter:l.cosOuter,penumbraCos:l.isSpot?l.cosOuter+1/Math.max(l.invCosRange,1e-8):-1,radius:l.radius??.01,smooth:l.smoothM2??0,
  flags:l.castsShadow?LIGHT_FLAG_SOURCE_SHADOW:0})));
}
/** Place complete variable-length directory at end of the actual trace buffer,
 * leave existing per-tile region unchanged, and stamp its exact exclusive end. */
export function packGlassSourceSuffix(source:GlassSourceDirectory,bufferBytes:number,traceLimitBytes:number,deltaDirection=false):{readonly byteOffset:number;readonly words:Uint32Array}{
 const offset=bufferBytes-source.words.byteLength;
 const deltaBytes=deltaDirection?traceLimitBytes/GLASS_TRACE_RECORD_VEC4S:0;
 if(offset<traceLimitBytes+deltaBytes||offset%16!==0||traceLimitBytes%16!==0||deltaBytes%16!==0||source.words.byteLength%16!==0)throw new RangeError("Glass source directory overlaps actual trace records or delta direction sidecar");
 const start=offset/16,limit=traceLimitBytes/16,words=source.words.slice();
 if(!Number.isSafeInteger(start)||start>=0xffffffff||limit>=0x80000000)throw new RangeError("Glass source directory exceeds actual storage address domain");
 for(const at of source.relativeProfileWords)words[at]=words[at]!+start;
 words.set([source.count,start,limit|(deltaDirection?0x80000000:0),GLASS_SOURCE_FOOTER_MAGIC],words.length-4);
 return {byteOffset:offset,words};
}
