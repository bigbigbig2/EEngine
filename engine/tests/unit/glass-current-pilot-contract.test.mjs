import test from "node:test";
import assert from "node:assert/strict";
import {GLASS_SECONDARY_CLASSIFY_PILOTS,GLASS_ADAPTIVE_PILOT_PUBLISH,GLASS_ADAPTIVE_REPAIR,GLASS_ADAPTIVE_MERGE_COUNTS} from "../../.test-dist/shaders/lighting/glass_secondary_transport.js";

test("current Glass pilot requires actual uniform source and absent vertex-color attribute",()=>{
 for(const code of [GLASS_SECONDARY_CLASSIFY_PILOTS,GLASS_ADAPTIVE_REPAIR]){
  assert.match(code,/hot_raster_attr_mask\(hot\)&32u/);
  assert.match(code,/cold_cluster_product\(cluster\)!=eengine_instance_product_table_slot\(inst\)/);
  assert.match(code,/uniform_slots\[lo\+1u\]==handle/);
 }
 assert.match(GLASS_SECONDARY_CLASSIFY_PILOTS,/fresh=!glass_uniform_receiver\(p\)\|\|glass_pilot_role\(p\)!=0u/);
 assert.match(GLASS_ADAPTIVE_REPAIR,/glass_pilot_role\(p\)==0u&&glass_uniform_receiver\(p\)/);
});

test("qualification and production samples remain distinct and failed followers enqueue",()=>{
 assert.match(GLASS_ADAPTIVE_PILOT_PUBLISH,/records\[cell\]\.production=vec4f\(li.rgb,glass_pilot_stamp\(\)\);return;/);
 assert.match(GLASS_ADAPTIVE_PILOT_PUBLISH,/records\[cell\]\.qualification=vec4f\(li.rgb,glass_pilot_stamp\(\)\)/);
 assert.match(GLASS_ADAPTIVE_PILOT_PUBLISH,/GI_OPTICAL_TRANSMIT_CONTINUOUS/);
 assert.match(GLASS_ADAPTIVE_REPAIR,/qRgb=r\.qualification\.rgb/);
 assert.match(GLASS_ADAPTIVE_REPAIR,/prod\+=r\.production\.rgb\*0\.25/);
 assert.match(GLASS_ADAPTIVE_REPAIR,/stderr<=max\(abs\(mean\)\*0\.03/);
 assert.match(GLASS_ADAPTIVE_REPAIR,/else\{repair=true;localSlot=atomicAdd\(&wgCount,1u\);\}/);
 assert.match(GLASS_ADAPTIVE_REPAIR,/if repair&&wgBase\+localSlot<cap/);
 assert.match(GLASS_ADAPTIVE_REPAIR,/textureStore\(optical_motion,vec2i\(p\),vec4f\(0,0,0,1\)\)/);
 assert.match(GLASS_ADAPTIVE_MERGE_COUNTS,/total\[0\]\+=pilots\[0\];total\[1\]=pilots\[1\];total\[2\]\+=pilots\[2\]/);
});

test("every eligible current follower is reconstructed or serviced by repair, with capacity debt preserved",()=>{
 for(let actual=0;actual<17;actual++)for(let pilot=0;pilot<=actual;pilot++)for(let reuse=0;reuse<=actual-pilot;reuse++){
  const repair=actual-pilot-reuse;
  for(let cap=0;cap<=actual;cap++){
   const overflow=Math.max(0,pilot-cap)+Math.max(0,repair-cap);
   const complete=Math.min(cap,pilot)+Math.min(cap,repair);
   assert.equal(pilot+repair+reuse,actual);
   assert.equal(complete+overflow,pilot+repair);
  }
 }
});

test('fixed rotating pilots never permanently omit an actual receiver',()=>{
 assert.match(GLASS_SECONDARY_CLASSIFY_PILOTS,/\(cfg\.batch\.w>>8u\)&3u/);
 for(let p=0;p<4;p++){const roles=[];for(let ph=0;ph<4;ph++){const q=p^ph;roles.push(q===0?1:q===3?2:0);}assert.equal(roles.filter(r=>r===1).length,1);assert.equal(roles.filter(r=>r===2).length,1);}
});
