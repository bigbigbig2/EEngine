import assert from 'node:assert/strict';
import test from 'node:test';
import {canPartitionSecondaryEvents,secondaryEventScratchBytes,giSecondaryEventPartitionWgsl,GI_SECONDARY_EVENT_RESET_WGSL,GI_SECONDARY_EVENT_TAIL_WGSL,GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL,GI_SECONDARY_EVENT_GATE_COUNT,secondaryEventGateBytes,giSecondaryEventResetWgsl,giSecondaryEventTailWgsl,giSecondarySolidScatterPartitionWgsl} from '../../.test-dist/shaders/gi/gi_secondary_events.js';
import {giForwardSecondaryDirectWgsl,giForwardSecondarySeedWgsl} from '../../.test-dist/shaders/gi/gi_forward_secondary.js';
import {conservativeRasterUnionPixels} from "../../.test-dist/render/reflections/SecondaryReceiverBound.js";
import {giForwardShadeWgsl} from '../../.test-dist/shaders/gi/gi_forward_incident.js';

test('actual mutually exclusive compact event lists share a single charged capacity',()=>{
 for(const n of [1,2,31,32,63,64,65,127,128,129,4096]){
  for(const a of [0,Math.floor(n/2),n]){
   const b=n-a, lanes=new Set();
   for(let i=0;i<a;i++)lanes.add(i);
   for(let i=0;i<b;i++)lanes.add(n-1-i);
   assert.equal(lanes.size,n);
   assert.equal(secondaryEventScratchBytes(n),Math.max(16,n*8)+80);
  }
 }
 assert.equal(canPartitionSecondaryEvents(15,true,true,true),false);
 assert.equal(canPartitionSecondaryEvents(16,false,false,false),false);
 assert.equal(canPartitionSecondaryEvents(16,false,true,false),true);
 const src=giSecondaryEventPartitionWgsl(true,true,true);
 assert.match(src,/sourceMap\[i\]/);assert.match(src,/state!=2u/);
 assert.match(src,/h\.x==0u&&h\.z==1u&&eta>0\.0/);
 assert.match(src,/let tag=fgi_sky_source\(index\)\.z;if tag==1\.0\|\|tag==2\.0\{/);
 // A volume event must not even load the behind-surface exact closure.
 assert.match(src,/if tag==1\.0\|\|tag==2\.0\{\s*let s=exactMaterials\[i\]/);
 assert.match(src,/lanes\[wave\.y-1u-at\]=vec2u\(i,index\)/);
 assert.doesNotMatch(src,/localSolid/); // real local geometry has already resolved its own original queue; no packed PathID sideband
 assert.match(src,/atomicMax\(&ordinaryArgs\[0\],\(end\+31u\)\/32u\)/);
 assert.match(src,/atomicMax\(&complexArgs\[4\],\(end\+63u\)\/64u\)/);
});

test('ordinary actual kernels keep base response and exact spawn, but not the solid or volume solver',()=>{
 for(const depth of [false,true]){
  const direct=giForwardSecondaryDirectWgsl(true,true,depth,true,true,true,true,'ordinary');
  const seed=giForwardSecondarySeedWgsl(depth,true,true,true,true,false,'ordinary');
  const complex=giForwardSecondarySeedWgsl(depth,true,true,true,true,false,'complex');
  // Common declarations can exist for the full ABI; actual entry code must
  // never execute the rare branch or access the separate extended record.
  const main=s=>s.slice(s.lastIndexOf('fn main('));
  for(const source of [main(direct),main(seed)]){
   assert.doesNotMatch(source,/gi_medium_interface\(|gi_secondary_apply_extended\(|volume\{var eventSeed/);
   assert.match(source,/let entry=eventLanes\[job\]/);
  }
  assert.match(main(seed),/GI_RAY_SURFACE_SPAWN_BIT/);
  assert.match(main(seed),/fgi_store_common\(index,vec4u\(/);
  assert.doesNotMatch(main(seed),/prior\.eventPosition/);
  assert.match(main(complex),/gi_medium_interface\(/);
  assert.match(main(complex),/gi_secondary_apply_extended\(/);
  assert.match(main(complex),/eventLanes\[wave\.y-1u-job\]/);
 }
 const terminal=giForwardShadeWgsl(true,true,'generic-secondary',true,true,false,'ordinary');
 assert.match(terminal,/FgiOrdinaryOutgoingPath\(fgi_state\(index\)/);
 assert.match(terminal,/pathMap\[job\]/);
 assert.match(GI_SECONDARY_EVENT_TAIL_WGSL,/nextArgs\[lane\]=/);
 assert.match(GI_SECONDARY_EVENT_TAIL_WGSL,/rays\[i\]=empty/);
 assert.match(GI_SECONDARY_EVENT_RESET_WGSL,/i<12u/);
});


test('actual projected pixel bound counts overlap once at inclusive raster precision',()=>{
 const cases=[[],[[0,0,0,0]],[[0,0,7,7],[4,4,11,11]],[[0,0,3,3],[4,0,7,3]],[[1,1,3,3],[2,0,4,5],[0,4,6,5]],[[1,1,8,8],[2,2,4,4]]];
 for(const rects of cases){const set=new Set();for(const [x0,y0,x1,y1] of rects)for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++)set.add(`${x}/${y}`);assert.equal(conservativeRasterUnionPixels(rects),set.size);}
});


test('actual activity tail is written by the input partition, not stale output or the tail itself',()=>{
 const source=giSecondaryEventPartitionWgsl(true,true,true,true);
 assert.match(source,/if i==0u&&count\.w>0u\{actualGate\[0\]=1u;\}/);
 assert.match(GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL,/nextArgs\[lane\]=v;alternateArgs\[lane\]=v;/);
 assert.match(GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL,/gates\[g\]=0u;gates\[g\+1u\]=1u;gates\[g\+2u\]=1u;/);
 assert.equal(secondaryEventGateBytes(256),GI_SECONDARY_EVENT_GATE_COUNT*256);
 // Independent control: every valid finite survival sequence covers all active
 // work, including a positive final wave with zero emitted survivors. An
 // initially empty primary must not resurrect previous-chunk args.
 for(const start of [0,1,17,65])for(let stop=0;stop<8;stop++){
   const args=[0,0];let current=start,parity=0,dispatches=0,expected=0;
   for(let d=0;d<12;d++){
     if(current>0){expected++;const output=d<stop?current:0;args[parity]=output;args[1-parity]=0;dispatches++;}
     else assert.equal(args[parity],0);
     current=args[parity];parity=1-parity;
   }
   assert.equal(dispatches,expected);
 }
});


test('actual medium terminal and scatter frontiers exhaust disjoint path identities',()=>{
  const src=giSecondaryEventPartitionWgsl(true,true,true,true,true,true);
  assert.match(src,/needed=state==1u&&\(gasTag==1\.0\|\|gasTag==2\.0\)&&\(fgi_throughput\(index\)\.w==2\.0\|\|hitState!=1u\|\|terminalMaterial\)/);
  assert.match(src,/index=sourceMap\[i\];\s*if index<wave.y&&index<fgi_path_capacity\(\)/);
  const solid=giSecondarySolidScatterPartitionWgsl(true);assert.match(solid,/row=complexLanes\[wave.y-1u-id.x\];valid=row.x<wave.y&&row.y<wave.y/);
  assert.match(solid,/if solid\{opticalLanes\[solidBase\+slot\]=row;\}else\{opticalLanes\[wave.y-1u-residualBase-slot\]=row;/);assert.doesNotMatch(solid,/localSolid/);
  assert.match(src,/terminalLanes\[wave\.y-1u-at\]=vec2u\(i,index\)/);
  assert.match(src,/lanes\[wave\.y-1u-at\]=vec2u\(i,index\)/);
 assert.doesNotMatch(src,/localSolid/); // real local geometry has already resolved its own original queue; no packed PathID sideband
  for(const event of ['ordinary','complex']){
    const t=giForwardShadeWgsl(true,true,'generic-secondary',true,true,false,event,true,true,true);
    const wrapper=t.slice(t.lastIndexOf('fn main('));assert.match(wrapper,/terminal_lane\(id\);\s*if fgi_state\(index\)\.x==2u\{return;\}/);
    assert.match(wrapper,/atomicAdd\(&scatterArgs\[3\],1u\)/);assert.doesNotMatch(t,/cacheContribution/);
  }
  const seed=giForwardSecondarySeedWgsl(true,true,true,true,true,false,'complex',true,true);assert.doesNotMatch(seed,/cacheContribution/);
  assert.match(giSecondaryEventResetWgsl(true,true),/terminalOrdinaryArgs\[lane\]=v;terminalComplexArgs\[lane\]=v/);
  assert.match(giSecondaryEventTailWgsl(true),/terminalOrdinaryArgs\[lane\]=v;terminalComplexArgs\[lane\]=v/);
  for(const n of [1,63,64,65,1040640])assert.equal(secondaryEventScratchBytes(n,true)-secondaryEventScratchBytes(n),Math.max(16,n*8)+64);
  const lanes=Array.from({length:108},(_,i)=>({index:i,state:i%11===0?2:i%13===0?3:1,tag:i%5===0?3:1,delta:i%7===0,miss:i%9===0,terminal:i%6===0}));
  const terminal=lanes.filter(x=>x.state===1&&x.tag===1&&(x.delta||x.miss||x.terminal));
  const independentComplete=new Set(terminal.filter(x=>x.miss||x.terminal).map(x=>x.index));
  const scatter=lanes.filter(x=>x.state!==2&&!terminal.includes(x)).concat(terminal.filter(x=>!independentComplete.has(x.index)));
  assert.equal(new Set(scatter.map(x=>x.index)).size,scatter.length);
  assert.deepEqual(scatter.map(x=>x.index).sort((a,b)=>a-b),lanes.filter(x=>x.state!==2&&!independentComplete.has(x.index)).map(x=>x.index));
});
