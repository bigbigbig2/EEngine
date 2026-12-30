import "../webgpu-test-globals.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {giCurrentRiskProjectionPlan,giCurrentRiskSourceMasks} from "../../.test-dist/render/gi/GiCurrentRiskProjection.js";
import {GiWorldSdf} from "../../.test-dist/render/gi/GiWorldSdf.js";
import {GI_CURRENT_RISK_PROJECTION_WGSL} from "../../.test-dist/shaders/gi/gi_current_risk_projection.js";
import {giBroadUncertainRiskWgsl} from "../../.test-dist/shaders/gi/gi_broad_uncertain_risk.js";

test("actual TLAS size and missing/dynamic membership are shared, bounded and not globally invalidated",()=>{
 assert.deepEqual(giCurrentRiskProjectionPlan(163,256*64),{leafLimit:256,nodeCount:512,bytes:16400,maskWords:6,maskBytes:48,allocationBytes:16464});
 assert.deepEqual(giCurrentRiskProjectionPlan(2,128),{leafLimit:2,nodeCount:4,bytes:144,maskWords:1,maskBytes:16,allocationBytes:176});
 assert.deepEqual(giCurrentRiskProjectionPlan(32,32*64),{leafLimit:32,nodeCount:64,bytes:2064,maskWords:1,maskBytes:16,allocationBytes:2096});
 assert.ok(giCurrentRiskProjectionPlan(20726,262144*64)!==null);
 assert.equal(giCurrentRiskProjectionPlan(257,256*64),null);
 assert.equal(giCurrentRiskProjectionPlan(163,257*64),null);
 assert.deepEqual([...giCurrentRiskSourceMasks(3,Uint32Array.of(1,2,3,1,2,4,1,2,5),new Set(["1:2:4"]),true,Uint32Array.of(4))],[2,4]);
 assert.deepEqual([...giCurrentRiskSourceMasks(3,undefined,null,true,Uint32Array.of(4))],[7,4]);
 assert.deepEqual([...giCurrentRiskSourceMasks(3,undefined,null,false)],[0,0]);
 assert.match(GI_CURRENT_RISK_PROJECTION_WGSL,/let q=top\[n\]/);
 assert.match(GI_CURRENT_RISK_PROJECTION_WGSL,/atomicOr\(&projected\[4u\+p\*8u\+7u\],riskBits\)/);
 const owner=readFileSync(new URL("../../src/render/gi/GiRenderer.ts",import.meta.url),"utf8");
 assert.match(owner,/this\.broadRiskPublication\s*=\s*risk/);
 assert.doesNotMatch(owner,/allSceneBoundsPublication|currentAllSceneBounds/);
 const wq=readFileSync(new URL("../../src/render/WorldSceneQuery.ts",import.meta.url),"utf8");
 assert.match(wq,/prepareCurrentRisk\(command:\s*GPUCommandContext\)/);
 assert.doesNotMatch(owner,/currentBroadUncertainBounds\(|packBroadUncertainRisk\(/);
});

function next(n){for(let j=n;j>1;j>>=1)if((j&1)===0)return j+1;return 0;}
function overlaps(a,b,box,pad=0){let lo=0,hi=1;for(let i=0;i<3;i++){
 const r=b[i]-a[i],l=box.lo[i]-pad,h=box.hi[i]+pad;
 if(Math.abs(r)<1e-9){if(a[i]<l||a[i]>h)return false;}
 else{let x=(l-a[i])/r,y=(h-a[i])/r;lo=Math.max(lo,Math.min(x,y));hi=Math.min(hi,Math.max(x,y));if(lo>hi)return false;}
 }return lo<=hi;}
function build(leaves,limit){
 const nodes=Array.from({length:limit*2},()=>({lo:[Infinity,Infinity,Infinity],hi:[-Infinity,-Infinity,-Infinity],flags:0,ordinal:-1}));
 for(let i=0;i<leaves.length;i++)nodes[limit+i]={...leaves[i],flags:1|(leaves[i].risk?2:0)|(leaves[i].omitted?4:0),ordinal:i};
 for(let n=limit-1;n>0;n--){const l=nodes[2*n],r=nodes[2*n+1];nodes[n]={
  lo:l.lo.map((v,i)=>Math.min(v,r.lo[i])),hi:l.hi.map((v,i)=>Math.max(v,r.hi[i])),flags:l.flags|r.flags,ordinal:-1};}
 return nodes;
}
function clear(nodes,limit,a,b,mask,exclude=-1,pad=0){for(let n=1;n;){
 const j=nodes[n];if(!(j.flags&mask)||!overlaps(a,b,j,pad)){n=next(n);continue;}
 if(n>=limit){if(mask===1&&j.ordinal===exclude){n=next(n);continue;}return false;}
 n*=2;
 }return true;}
test("stackless heap risk and exact competitors equal brute force over every actual leaf",()=>{
 let seed=123456789;const rnd=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2**32);
 for(const count of [1,2,5,163]){
  const limit=2**Math.ceil(Math.log2(count)),leaves=Array.from({length:count},(_,i)=>{
   const lo=Array.from({length:3},()=>rnd()*12-6);return {lo,hi:lo.map(v=>v+.2+rnd()),risk:i%3===0,omitted:i%6===0};
  });
  const nodes=build(leaves,limit);
  for(let j=0;j<300;j++){
   const a=Array.from({length:3},()=>rnd()*14-7),b=Array.from({length:3},()=>rnd()*14-7),exclude=j%count;
   assert.equal(clear(nodes,limit,a,b,2,-1,.1),!leaves.some(l=>l.risk&&overlaps(a,b,l,.1)));
   assert.equal(clear(nodes,limit,a,b,4,-1,.1),!leaves.some(l=>l.omitted&&overlaps(a,b,l,.1)));
   assert.equal(clear(nodes,limit,a,b,1,exclude),!leaves.some((l,i)=>i!==exclude&&overlaps(a,b,l)));
  }
 }
 const leaf={lo:[-3e30,-3e30,-3e30],hi:[3e30,3e30,3e30],risk:true};
 assert.equal(clear(build([leaf],1),1,[0,0,0],[1,0,0],2),false,"actual unbounded unknown may never prove a miss");
 const riskSrc=giBroadUncertainRiskWgsl("packet");
 assert.match(riskSrc,/let activeMask=select\(select\(2u,1u,ownSolved\),4u,omittedShadow\)/);
 assert.match(riskSrc,/let effMask=select\(select\(activeMask,8u,originOrdinal==0xfffffffcu\),16u,originOrdinal==0xfffffffeu\)/);
});

test("settled SDF publication belongs to actual geometry generation and current command, not cache step cadence",()=>{
 const w=Object.create(GiWorldSdf.prototype);
 Object.assign(w,{coarseAndFarOnlyMode:false,localInstancesInitialized:true,directoryGeneration:7,pendingTableResets:[],
  qualifiedTraceCommand:null,qualifiedTraceSerial:-1,hasPendingWork:g=>g.serial!==7});
 Object.defineProperty(w,"ready",{value:true});
 const g={serial:7},a={id:1,closed:false,observeSubmission(x){this.obs=x;}},b={id:2,closed:false,observeSubmission(x){this.obs=x;}};
 assert.equal(w.republishSettledTrace(a,g),true);
 assert.equal(w.qualifiedTraceReady(b,7),false);
 assert.equal(w.republishSettledTrace(b,g),true);
 assert.equal(w.qualifiedTraceReady(b,7),true);
 assert.equal(w.republishSettledTrace(b,{serial:8}),false);
 b.obs.aborted();assert.equal(w.qualifiedTraceReady(b,7),false);
 w.coarseAndFarOnlyMode=true;
 assert.equal(w.canRepublishSettledTrace(g),false);
});
test("whole-scene escape requires the actual current finite TLAS root, not atlas exit",()=>{
 const source=giBroadUncertainRiskWgsl("packet");
 assert.match(source,/fn gi_broad_scene_exit\(/);
 assert.match(source,/packet\[riskHeader\+1u\]!=2u\|\|packet\[riskHeader\+2u\]!=lease/);
 assert.match(source,/!all\(abs\(lo\)<=vec3f\(1\.0e25\)\)/);
 assert.match(source,/end<tMax/);
 // Independent exact slab result for bounded geometry and true positive ray.
 const slab=(o,d,lo,hi,tMax)=>{
  if(lo.some(x=>Math.abs(x)>1e25)||hi.some(x=>Math.abs(x)>1e25))return null;
  let a=0,b=Infinity;
  for(let k=0;k<3;k++){
   if(d[k]===0){if(o[k]<lo[k]||o[k]>hi[k])return 0;continue;}
   const x=(lo[k]-o[k])/d[k],y=(hi[k]-o[k])/d[k];a=Math.max(a,Math.min(x,y));b=Math.min(b,Math.max(x,y));
   if(a>b)return 0;
  }
  return b<tMax?b:null;
 };
 assert.equal(slab([0,0,0],[1,0,0],[-1,-1,-1],[1,1,1],10),1);
 assert.equal(slab([2,0,0],[1,0,0],[-1,-1,-1],[1,1,1],10),0);
 assert.equal(slab([4,0,0],[-1,0,0],[-1,-1,-1],[1,1,1],3),null);
 assert.equal(slab([0,0,0],[1,0,0],[-3e30,-1,-1],[3e30,1,1],10000),null);
 const sdf=readFileSync(new URL("../oracle/reference/gi-world-sdf-legacy-trace.mjs",import.meta.url),"utf8");
 const begin=sdf.indexOf("fn gi_world_trace_coarse_segment_qualified");
 assert.ok(begin>=0);
 assert.match(sdf.substring(begin,begin+1200),/h\.kind!=\$\{GI_WORLD_TRACE_KIND\.hit\}u&&h\.kind!=\$\{GI_WORLD_TRACE_KIND\.clearToEnd\}u/);
});

test("omitted exact shadow never loses a later omitted bit after broad ancestry is already marked",()=>{
 const leaves=[{lo:[0,0,0],hi:[1,1,1],risk:true,omitted:false},{lo:[3,0,0],hi:[4,1,1],risk:true,omitted:true}];
 const tree=build(leaves,2);assert.equal(tree[1].flags,7);
 assert.equal(clear(tree,2,[-1,.5,.5],[2,.5,.5],4),true);
 assert.equal(clear(tree,2,[-1,.5,.5],[5,.5,.5],4),false);
 assert.match(GI_CURRENT_RISK_PROJECTION_WGSL,/if \(previous&riskBits\)==riskBits/);
 assert.match(GI_CURRENT_RISK_PROJECTION_WGSL,/if omittedShadow\{flags\|=4u;\}/);
 const shader=giBroadUncertainRiskWgsl("packet");
 assert.match(shader,/fn gi_broad_exact_shadow_omitted_clear/);
 assert.match(shader,/lease,0xffffffffu,false,true/);
});
