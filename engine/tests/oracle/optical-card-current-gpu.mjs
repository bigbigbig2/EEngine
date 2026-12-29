/** Scoped optical mechanism on the exact same real retained V5 triangles,
 * admitted source row and actual Native textured capture as world-card L1.
 * The receiver paths are explicit controlled inputs to the production owner;
 * no complete renderer/scene benchmark, no fabricated geometry or radiance. */
import assert from "node:assert/strict";
import {runWorldCardGridCurrentGpu} from "./world-card-grid-current-gpu.mjs";
import {giSecondaryWorldCardWgsl} from "../../.test-dist/shaders/gi/gi_secondary_world_card.js";
import {giForwardPathArenaBytes} from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import {giCompactFactArenaLayout,giCompactFactArenaFooter,GI_CURRENT_ADDRESS_HINT_MAGIC as ADDRESS_HINT} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {giSelectedEventQueueBytes,GI_SELECTED_EVENT_HEADER_WORDS as H} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {giWorldCardGridWgsl} from "../../.test-dist/shaders/gi/gi_world_card_grid.js";
import {GI_OPTICAL_SAMPLE_BANKS as BANKS,GI_OPTICAL_SAMPLE_WAVE_BIT} from "../../.test-dist/shaders/gi/gi_optical_sample.js";

async function opticalControl(device,c){
 const {make,pipe,dispatch,read,B,uniform,grid,field,risk,life,p,origin,direction,lease,slot,selected,expectedLo,gridWords,gridOff,sourceDirectory}=c;
 const n=5,rbits=new Uint32Array(n*12),rf=new Float32Array(rbits.buffer),origins=new Float32Array(n*4);
 const put=(i,o,d,near=.001)=>{const a=i*12;rf.set([...o,near,...d,512],a);rbits.set([4,11,0,0],a+8);origins.set([...o,1],i*4);};
 put(0,origin,direction);put(1,origin,direction);put(2,origin,direction);put(3,[2.25,.25,3],[0,0,-1]);put(4,[-1.25,.5,3],[0,0,-1]);
 const rays=make(rbits),actual=make(Uint32Array.of(1,1,1,n),uniform),wave=make(Uint32Array.of(7,n,lease,2|GI_OPTICAL_SAMPLE_WAVE_BIT),uniform),originBuffer=make(origins);
 const pathWords=new Uint32Array(giForwardPathArenaBytes(n,true,false)/4),pf=new Float32Array(pathWords.buffer);
 pathWords[0]=n;
 const pathBase=i=>4+16*i,mediumBase=i=>4+16*n+4*i;
 for(let i=0;i<n;i++){
   const k=pathBase(i);pathWords.set([1,i,3,0x12340000+i],k);
   pf.set([.125,.25,.5,1],k+4);pf.set([.5,.25,.75,1],k+8);pf.set([...origin,i===1?0:1],k+12);
   const m=mediumBase(i);pathWords[m]=i===2?1:0;pathWords[m+2]=1;pf[m+3]=1;
 }
 const pathBuffer=make(pathWords),outputWords=new Float32Array(n*BANKS*4).fill(-17),output=make(outputWords),map=make(Uint32Array.from([0,1,2,3,4])),selectedBuffer=make(giSelectedEventQueueBytes(n));
 const receiptWords=new Uint32Array(n*8),receiptF=new Float32Array(receiptWords.buffer);
 for(let i=0;i<n;i++){receiptF[i*8+2]=i===1?.01:.5;receiptWords[i*8+3]=0xfc000001;}
 const receipt=make(receiptWords);
 const factLayout=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),hintWords=new Uint32Array(factLayout.bytes/4);hintWords.set(giCompactFactArenaFooter(factLayout),factLayout.footerOffset/4);
 const hints=make(hintWords);
 const [primary,continuation,local]=await Promise.all([pipe(giSecondaryWorldCardWgsl(false,true,false,true)),pipe(giSecondaryWorldCardWgsl(false,true,false,false)),pipe(giSecondaryWorldCardWgsl(false,true,true,false))]);
 const base=(isPrimary)=>[B(0,rays),B(1,actual),B(2,isPrimary?originBuffer:map),B(3,pathBuffer),B(4,output),B(5,wave),B(6,grid),B(7,field),B(8,risk),B(9,life)];
 const close=(x,y)=>Math.abs(x-y)<=1e-5*Math.max(1,Math.abs(y));
 function reset(){device.queue.writeBuffer(pathBuffer,0,pathWords);device.queue.writeBuffer(output,0,outputWords);device.queue.writeBuffer(map,0,Uint32Array.from([0,1,2,3,4]));device.queue.writeBuffer(selectedBuffer,0,new Uint32Array(selectedBuffer.size/4));device.queue.writeBuffer(receipt,0,receiptWords);device.queue.writeBuffer(hints,0,hintWords);}
 function verify(out,pw,mapping,isPrimary){
   assert.equal(out[3],3,"current addressed card is provisional actual outgoing");assert.equal(pw[pathBase(0)],2,"successful lane terminates");
   if(isPrimary){assert.equal(pw[pathBase(0)+1],0xfc000001,"real primary marker prevents stale Native/material reads");}
   else{assert.equal(pw[pathBase(0)+2],3);assert.equal(pw[pathBase(0)+3],0x12340000);assert.equal(mapping[0],0xffffffff);}
   for(let k=0;k<3;k++){const expected=isPrimary?expectedLo[k]:[.125,.25,.5][k]+[.5,.25,.75][k]*expectedLo[k];assert.ok(close(out[k],expected),JSON.stringify({out:[...out.slice(0,4)],expectedLo,expected}));}
   for(let bank=4;bank<6;bank++)assert.deepEqual([...out.slice(bank*n*4,bank*n*4+4)],[0,0,0,0],"card never invents exact optical hit guide");
   for(let i=1;i<n;i++){
     assert.notEqual(pw[pathBase(i)],2,"sharp, inside-medium, competing plane, or alpha risk cannot terminate early "+i);
     if(!isPrimary){assert.equal(mapping[i],i);assert.deepEqual([...pw.slice(pathBase(i),pathBase(i)+16)],[...pathWords.slice(pathBase(i),pathBase(i)+16)]);}
   }
 }
 let cmd=device.createCommandEncoder();dispatch(cmd,primary,[[0,[...base(true),B(10,selectedBuffer),B(11,receipt),B(12,hints)]]]);
 let raw=await read(cmd,[[output,0,output.size],[pathBuffer,0,pathBuffer.size],[selectedBuffer,0,selectedBuffer.size],[receipt,0,receipt.size],[hints,0,hints.size]]);
 const oSize=output.size/4,pSize=pathBuffer.size/4,sSize=selectedBuffer.size/4;
 let w=new Uint32Array(raw),f=new Float32Array(raw),q=oSize+pSize;verify(f.slice(0,oSize),w.slice(oSize,q),null,true);
 assert.equal(w[q+3],4);assert.deepEqual([...w.slice(q+H,q+H+4)].sort((x,y)=>x-y),[1,2,3,4]);
 const rr=q+sSize;assert.equal(w[rr],4,"separate card endpoint receipt, not raw exact identity");assert.equal(w[rr+1],1);assert.ok(close(f[rr+2],3));
 for(let k=0;k<3;k++)assert.ok(close(f[rr+4+k],p[k]));
 const hi=rr+receipt.size/4;assert.equal(w[q+15],ADDRESS_HINT);
 assert.equal(w[hi+20+19],ADDRESS_HINT,"a sharp original primary remains precise with a true address");
 assert.deepEqual([...w.slice(hi+20,hi+24)],[0,1,0,(sourceDirectory<<5)>>>0]);
 assert.deepEqual([...w.slice(hi+24,hi+36)],[...rbits.slice(12,24)],"unchanged physical original ray, including original rules");
 const hintLow=f[hi+36],hintHigh=f[hi+37];assert.ok(hintLow<=3&&hintHigh>=3);
 for(let i=2;i<n;i++)assert.equal(w[hi+i*20+19],0,"medium or unsupported geometry cannot invent an address");
 const primaryRGB=[...f.slice(0,3)];
 reset();cmd=device.createCommandEncoder();dispatch(cmd,continuation,[[0,[...base(false),B(10,selectedBuffer),B(12,hints)]]]);
 raw=await read(cmd,[[output,0,output.size],[pathBuffer,0,pathBuffer.size],[selectedBuffer,0,selectedBuffer.size],[map,0,map.size]]);
 w=new Uint32Array(raw);f=new Float32Array(raw);verify(f.slice(0,oSize),w.slice(oSize,q),w.slice(q+sSize),false);
 assert.equal(w[q+3],4);assert.deepEqual([...w.slice(q+H,q+H+4)].sort((x,y)=>x-y),[1,2,3,4]);const continuedRGB=[...f.slice(0,3)];
 reset();cmd=device.createCommandEncoder();dispatch(cmd,local,[[0,base(false)]]);
 raw=await read(cmd,[[output,0,output.size],[pathBuffer,0,pathBuffer.size],[map,0,map.size]]);
 w=new Uint32Array(raw);f=new Float32Array(raw);verify(f.slice(0,oSize),w.slice(oSize,q),w.slice(q),false);assert.deepEqual([...f.slice(0,3)],continuedRGB,"local-prefix remaining route sees same original PathID result");
 // Default narrow primary is an address-only producer for the original
 // exact query, not a radiance/PathID/selected-frontier owner.
 const directPrimary=await pipe(giSecondaryWorldCardWgsl(false,true,false,true,true));
 reset();rbits[2*12+8]|=8;device.queue.writeBuffer(rays,0,rbits); // actual owned-interior ray
 const directBindings=[B(0,rays),B(1,actual),B(2,originBuffer),B(5,wave),B(6,grid),B(8,risk),B(12,hints)];
 cmd=device.createCommandEncoder();dispatch(cmd,directPrimary,[[0,directBindings]]);
 raw=await read(cmd,[[hints,0,hints.size],[pathBuffer,0,pathBuffer.size],[output,0,output.size],[selectedBuffer,0,selectedBuffer.size]]);
 w=new Uint32Array(raw);
 assert.equal(w[19],ADDRESS_HINT);assert.equal(w[39],ADDRESS_HINT);
 assert.deepEqual([...w.slice(24,36)],[...rbits.slice(12,24)],"direct original ray preserved");
 for(let i=2;i<n;i++)assert.equal(w[i*20+19],0,"owned interior or unsupported geometry remains exact");
 const hSize=hints.size/4;
 assert.deepEqual([...w.slice(hSize,hSize+pSize)],[...pathWords],"direct geometry never initializes another PathID");
 assert.deepEqual([...w.slice(hSize+pSize,hSize+pSize+oSize)],[...new Uint32Array(outputWords.buffer)],"direct geometry never owns outgoing");
 assert.ok(w.slice(hSize+pSize+oSize).every(x=>x===0),"no selected work queue");
 // Actual original raw markers must be cleared even if a malformed auxiliary
 // fact footer means this producer cannot publish a new address.
 const bad=hintWords.slice();for(let i=0;i<n;i++)bad[i*20+19]=ADDRESS_HINT;bad[factLayout.footerOffset/4+2]=0;
 device.queue.writeBuffer(hints,0,bad);cmd=device.createCommandEncoder();dispatch(cmd,directPrimary,[[0,directBindings]]);
 w=new Uint32Array(await read(cmd,[[hints,0,hints.size]]));
 for(let i=0;i<n;i++)assert.equal(w[i*20+19],0,"invalid arena cannot expose a stale raw hint");
 // Exact unique directory key and independent merged leaf are published by
 // actual geometry raster/ordered seal. A different absolute segment cannot
 // receive a coincidental row/local exclusion even on the same instance.
 const actualKey=(sourceDirectory<<5)>>>0;
 assert.equal(gridWords[gridOff+selected.cell+12],actualKey+1);
 assert.equal(gridWords[gridOff+selected.cell+15],1);
 const query=await pipe(`@group(0) @binding(0) var<storage,read> gridRows:array<u32>;
 @group(0) @binding(1) var<uniform> input:array<vec4f,3>;
 @group(0) @binding(2) var<storage,read_write> out:array<u32>;
 ${giWorldCardGridWgsl("gridRows")}
 @compute @workgroup_size(1) fn main(){let o=input[0].xyz;let d=input[1].xyz;let v=bitcast<vec4u>(input[2]);let a=gi_world_card_grid_query_spawn(o,d,.001,3.5,v.x,2u,v.y,-1.,true);let b=gi_world_card_grid_query_spawn(o,d,.001,3.5,v.x,2u,v.y+128u,-1.,true);out[0]=a.kind;out[1]=b.kind;out[2]=b.cell;}`);
 const qIn=new Uint32Array(12),qf=new Float32Array(qIn.buffer);qf.set(origin,0);qf.set(direction,4);qIn.set([lease,actualKey,0,0],8);
 const queryInput=make(qIn,uniform),queryOut=make(16);cmd=device.createCommandEncoder();dispatch(cmd,query,[[0,[B(0,grid),B(1,queryInput),B(2,queryOut)]]]);
 const keys=new Uint32Array(await read(cmd,[[queryOut,0,16]]));assert.equal(keys[0],2,"actual original unique triangle exclusion");assert.equal(keys[1],1,"different global directory address must retain real hit");
 return {primaryRGB,continuedRGB,primaryExactResidual:4,continuationExactResidual:4,localPrefixSamePath:true,originalUniqueTriangleExcluded:true,differentSegmentRetained:true,completeOrdinaryNoCore8:true,sharpPrimaryActualAddress:true,sharpPrimaryOriginalPhysicalRay:true,unsupportedNoAddress:true,directPrimaryNoSelectedQueue:true,directPrimaryRawOriginalRay:true,directPrimaryInvalidFooterClearsAllMarkers:true};
}

export async function runOpticalCardCurrentGpu(device){return runWorldCardGridCurrentGpu(device,opticalControl);}
export async function runProductSlotOpticalComparisonGpu(device){
 const zero=await runWorldCardGridCurrentGpu(device,opticalControl,0),nonzero=await runWorldCardGridCurrentGpu(device,opticalControl,3);
 for(const key of ["actualNativeTexture","directActualCardLo","fastDirect","genuineSky","exactOriginal","boundedRefinement","unpublishedAddressRetainedExact","reclaimedAddressRetainedExact","noCompleteCore8PipelineEncoded"])assert.deepEqual(zero[key],nonzero[key],"same actual optical product at zero/nonzero: "+key);
 assert.deepEqual(zero.optical,nonzero.optical,"same actual narrow/wide and continued physical results at zero/nonzero");
 return {identicalActualOpticalRoute:true,zero,nonzero};
}
