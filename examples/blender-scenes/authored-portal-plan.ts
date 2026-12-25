import { createAuthoredDirectionalSky, type AuthoredDirectionalSky } from "../../engine/src/material/InternalAuthoredDirectionalSky.ts";

type V = readonly [number,number,number];
const fail=(detail:string):never=>{throw new Error("UNRESOLVED_DIRECTIONAL_PORTAL_INPUT: "+detail);};
const vec=(v:unknown):V=>Array.isArray(v)&&v.length===3&&v.every(Number.isFinite)?[v[0],v[1],v[2]]:fail("invalid vector");
const sub=(a:V,b:V):V=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const dot=(a:V,b:V)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a:V,b:V):V=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const scale=(x:V,s:number):V=>[x[0]*s,x[1]*s,x[2]*s];
const len=(a:V)=>Math.hypot(...a);
interface RectInput{
  readonly identity:string; readonly nodeName:string; readonly sourceTriangleIndices:readonly number[];
  readonly corners:readonly V[]; readonly normal:V; readonly position:V; readonly direction:V; readonly right:V;
  readonly width:number; readonly height:number; readonly profile:AuthoredDirectionalSky;
}
interface VariantInput{readonly exportMaterial:string;readonly profile:AuthoredDirectionalSky;readonly cameraVisible:boolean;readonly shadowVisible:boolean;}
export interface AuthoredPortalPlan{readonly variants:readonly VariantInput[];readonly rects:readonly RectInput[];readonly nodes:readonly {nodeName:string;variant:string;shadowVisible:boolean}[];}
type Metadata={material:string;instances:{sourceName:string;nodeName:string;exportMaterial:string;rayVisibility:Record<string,boolean>;rectProposals:{sourceTriangleIndices:number[];corners:unknown[];authoredNormal:unknown;area:number}[]}[]};

/** Actual source metadata, never a guessed variant or fitted constant emitter. */
export function planAuthoredPortals(records:readonly unknown[]):AuthoredPortalPlan{
 const variants=new Map<string,VariantInput>(),nodes:AuthoredPortalPlan["nodes"][number][]=[],rects:RectInput[]=[];
 for(const raw of records){
  const rec=raw as Metadata;
  if(!rec?.material||!Array.isArray(rec.instances)||!rec.instances.length)fail("missing source instance identity");
  const profile=createAuthoredDirectionalSky(raw);
  for(const inst of rec.instances){
   const f=inst.rayVisibility;
   if(!inst.sourceName||!inst.nodeName||!f||typeof f.visible_camera!=="boolean"||typeof f.visible_shadow!=="boolean"||
    !["visible_diffuse","visible_glossy","visible_transmission","visible_volume_scatter"].every(k=>f[k]===true))fail("unknown source ray class");
   if(typeof inst.exportMaterial!=="string"||!inst.exportMaterial.startsWith("__ee_portal_")||nodes.some(n=>n.nodeName===inst.nodeName))fail("unverified/duplicate export identity");
   const variant={exportMaterial:inst.exportMaterial,profile,cameraVisible:f.visible_camera,shadowVisible:f.visible_shadow};
   const old=variants.get(inst.exportMaterial);
   if(old&&(old.profile.key!==profile.key||old.cameraVisible!==variant.cameraVisible||old.shadowVisible!==variant.shadowVisible))fail("ambiguous source variant");
   variants.set(inst.exportMaterial,variant);
   nodes.push({nodeName:inst.nodeName,variant:inst.exportMaterial,shadowVisible:f.visible_shadow});
   if(!Array.isArray(inst.rectProposals)||!inst.rectProposals.length)fail("unadmitted source geometry");
   const ids=new Set<number>();
   for(const p of inst.rectProposals){
    if(!Array.isArray(p.sourceTriangleIndices)||p.sourceTriangleIndices.length!==2||p.sourceTriangleIndices.some(i=>!Number.isInteger(i)||i<0||ids.has(i))||p.sourceTriangleIndices[0]===p.sourceTriangleIndices[1])fail("invalid/overlapping source triangles");
    p.sourceTriangleIndices.forEach(i=>ids.add(i));
    if(!Array.isArray(p.corners)||p.corners.length!==4)fail("missing source rectangle");
    const c=p.corners.map(vec), n=vec(p.authoredNormal),e=c.map((v,i)=>sub(c[(i+1)%4]!,v)),
     w=len(e[0]!),h=len(e[1]!),tol=Math.max(w,h)*2e-5;
    if(!(Math.min(w,h)>1e-6)||Math.abs(len(n)-1)>1e-5||Math.abs(dot(e[0]!,e[1]!))>w*h*1e-5||
     len(sub(e[0]!,scale(e[2]!,-1)))>tol||len(sub(e[1]!,scale(e[3]!,-1)))>tol||
     dot(cross(e[0]!,e[1]!),n)/(w*h)<1-1e-5||!Number.isFinite(p.area)||Math.abs(p.area-w*h)>w*h*2e-5)fail("rectangle geometry/winding/area mismatch");
    const position:V=[0,1,2].map(k=>c.reduce((sum,v)=>sum+v[k]!,0)/4) as unknown as V;
    const identity=inst.nodeName+"/tri:"+p.sourceTriangleIndices.join(",");
    rects.push({identity,nodeName:inst.nodeName,sourceTriangleIndices:[...p.sourceTriangleIndices],corners:c,normal:n,position,direction:scale(n,-1),right:scale(e[0]!,1/w),width:w,height:h,profile});
   }
  }
 }
 return {variants:[...variants.values()],rects,nodes};
}
export interface PortalProductBinding {
 readonly schema:string;readonly releaseId:string;readonly sourceSha256:string;readonly materialId:string;
 readonly sourceMapSha256:string;
 readonly variants:readonly {sourceIndex:number;exportMaterial:string;productIndex:number}[];
 readonly placements:readonly {nodeName:string;sourceNode:number;instanceId:number;productMaterials:readonly number[];flags:number}[];
}
/** The only material callback key is the compiler's actual product slot; never use display name or raw GLB index. */
export function bindAuthoredPortalProduct(plan:AuthoredPortalPlan,binding:PortalProductBinding,expected:{releaseId:string;sourceSha256:string;materialId:string}):ReadonlyMap<number,VariantInput>{
 if(binding?.schema!=="eengine-authored-portal-product-v1"||!["releaseId","sourceSha256","materialId"].every(k=>/^[a-f0-9]{64}$/.test(expected[k as keyof typeof expected])&&binding[k as keyof typeof expected]===expected[k as keyof typeof expected])||!(/^[a-f0-9]{64}$/.test(binding.sourceMapSha256)))fail("stale source/product mapping");
 if(binding.variants.length!==plan.variants.length||binding.placements.length!==plan.nodes.length)fail("incomplete/extra source-to-product identities");
 const result=new Map<number,VariantInput>();
 for(const variant of plan.variants){
  const entries=binding.variants.filter(v=>v.exportMaterial===variant.exportMaterial);
  if(entries.length!==1||!Number.isSafeInteger(entries[0]!.productIndex)||entries[0]!.productIndex<0||result.has(entries[0]!.productIndex))fail("ambiguous product material slot");
  result.set(entries[0]!.productIndex,variant);
 }
 for(const n of plan.nodes){
  const rows=binding.placements.filter(p=>p.nodeName===n.nodeName),slot=[...result].find(([,v])=>v.exportMaterial===n.variant)?.[0];
  if(rows.length!==1||rows.some(p=>p.productMaterials.length!==1||p.productMaterials[0]!==slot||Boolean(p.flags&2)!==n.shadowVisible))fail("actual product placement/material/shadow mismatch: "+n.nodeName);
 }
 if(new Set(binding.placements.map(p=>p.instanceId)).size!==binding.placements.length||binding.placements.some(p=>!Number.isSafeInteger(p.instanceId)||p.instanceId<0||!plan.nodes.some(n=>n.nodeName===p.nodeName)))fail("unbound product placement");
 return result;
}
