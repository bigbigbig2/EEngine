/** Capture-only audit of actual GI/World split trace+shade; no shader variant,
 * no diagnostic GPU work, no production allocation or timing-path changes.
 * Call with the actual module's GiSurfaceCache class before a representative
 * frame at which exact Core8 alpha source paths are already active. */
import {GiSurfaceCache} from "../../.test-dist/render/gi/GiSurfaceCache.js";
import {evaluateAuthoredDirectionalSky} from "../../.test-dist/material/InternalAuthoredDirectionalSky.js";
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
const sub=(a,b)=>a.map((x,i)=>x-b[i]);
const mag=a=>Math.hypot(...a);
export function installR301StaticAuthoredAudit({cacheClass=GiSurfaceCache,maximumCaptures=3,minimumFrame=0}={}){
 const captures=[],original=cacheClass.prototype.step;
 cacheClass.prototype.step=function(command,generation,input,sharedPass){
  const profiles=input.materials.lease.sources.filter(m=>m.authoredSky).map(m=>({slot:m.materialSlot,profile:m.authoredSky}));
  if(!profiles.length||input.frameIndex<minimumFrame||captures.length>=maximumCaptures)return original.call(this,command,generation,input,sharedPass);
  const begin=command.beginComputePass,owner=this;
  command.beginComputePass=function(desc,...rest){
   const pass=begin.call(this,desc,...rest);
   if(desc?.label==="GI/World trace & apply"&&captures.length<maximumCaptures){
    const end=pass.end.bind(pass),cmd=this;
    pass.end=function(){
     end();if(captures.length>=maximumCaptures)return;
     const buffers=[owner.splitCounters,owner.splitRays,owner.splitHits,owner.splitCellDirect,owner.staging];
     let bytes=0;const offsets=buffers.map(b=>{const p=bytes;bytes+=b.size;return p;});
     const readback=owner.device.createBuffer({label:"R3 actual authored GI split audit",size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
     buffers.forEach((b,i)=>cmd.copyBufferToBuffer(b,0,readback,offsets[i],b.size));
     captures.push({frame:input.frameIndex,profiles,offsets,bytes,readback,capacity:owner.splitHits.size/32});
    };
   }
   return pass;
  };
  try{return original.call(this,command,generation,input,sharedPass);}finally{command.beginComputePass=begin;}
 };
 function uninstall(){cacheClass.prototype.step=original;}
 async function read({sourceMeta,unboundNormals=new Map(),unboundNormalAt}={}){
  const result=[];
  for(const c of captures){
   await c.readback.mapAsync(GPUMapMode.READ);const data=c.readback.getMappedRange().slice(0);c.readback.unmap();c.readback.destroy();
   const [pc,pr,ph,pd,ps]=c.offsets.map(x=>x/4),u=new Uint32Array(data),f=new Float32Array(data);
   const count=Math.min(u[pc],c.capacity),bySlot=new Map(c.profiles.map(x=>[x.slot,x.profile]));
   const nodes=new Map((sourceMeta?.authoredPortalBinding?.placements??[]).map(p=>[String(p.productMaterials[0]),p.nodeName]));
   const rects=(sourceMeta?.directionalPortalProfiles??[]).flatMap(r=>r.instances.flatMap(i=>i.rectProposals.map(p=>({...p,nodeName:i.nodeName}))));
   const rows=[],byRay=new Map();let actualLeCompared=0,maximumRelativeError=0,bound=0,unbound=0;
   for(let i=0;i<count;i++){
    const h=ph+8*i,r=pr+8*i;
    if((u[h]&3)!==1||(u[h+7]&2)===0)continue;
    const slot=u[h]>>>2,tri=u[h+3],profile=bySlot.get(slot),origin=[f[r],f[r+1],f[r+2]],dir=[f[r+4],f[r+5],f[r+6]],hitT=f[h+2],hitP=origin.map((x,k)=>x+dir[k]*hitT),actual=[f[h+4],f[h+5],f[h+6]],registered=(u[h+7]&4)!==0;
    const productSlot=profile?.sourceGeometryIdentity?.split(":").at(-1),node=nodes.get(productSlot);let normal=unboundNormals.get(slot)??unboundNormalAt?.({slot,tri,hitP,dir,profile});
    if(node){const source=rects.find(q=>q.nodeName===node&&q.sourceTriangleIndices.includes(tri));normal=source?.authoredNormal;}
    let expected=null,error=null;
    if(profile&&normal){expected=evaluateAuthoredDirectionalSky(profile,dir.map(x=>-x),normal,dot(dir,normal)<0?1:0);error=Math.max(...actual.map((x,k)=>Math.abs(x-expected[k])/Math.max(1e-5,Math.abs(expected[k]))));maximumRelativeError=Math.max(maximumRelativeError,error);actualLeCompared++;}
    if(registered)bound++;else unbound++;
    const row={i,slot,tri,node,registered,origin,dir,hitT,hitP,actual,expected,error};rows.push(row);byRay.set(i,row);
   }
   const zeroTuples=[],independentTuples=[];
   const directSize=(ps-pd)/12;
   for(let i=0;i<directSize;i++){
    const d=pd+i*12,first=u[d+4],n=u[d+5];if(first===0xffffffff||n===0||n>4||first+n>count)continue;
    const tuple=Array.from({length:n},(_,k)=>byRay.get(first+k));if(tuple.some(x=>!x))continue;
    const stage=ps+i*8,flags=f[stage]>>>0;if((flags&4)===0)continue;
    const actual=[f[stage+1],f[stage+2],f[stage+3]];
    if(tuple.every(x=>x.registered)&&(u[d+11]&0x80000000)!==0)zeroTuples.push({i,n,actual,allActualSources:tuple.map(x=>({slot:x.slot,tri:x.tri,le:x.actual}))});
    if(tuple.every(x=>!x.registered)){const expected=[0,1,2].map(k=>tuple.reduce((s,x)=>s+x.actual[k],0)/n);independentTuples.push({i,n,actual,expected,sourceHits:tuple.map(x=>({slot:x.slot,tri:x.tri,hitP:x.hitP,le:x.actual}))});}
   }
   result.push({frame:c.frame,count,sourceHits:rows.length,bound,unbound,actualLeCompared,maximumRelativeError,zeroTuples,independentTuples,rows});
  }
  captures.length=0;return result;
 }
 return {uninstall,read,get captureCount(){return captures.length;}};
}
