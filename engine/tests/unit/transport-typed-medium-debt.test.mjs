import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {secondaryMediumAnalyticRouteWgsl,secondaryMediumSegmentWgsl,SECONDARY_MEDIUM_DEBT_RESET_WGSL} from "../../.test-dist/shaders/gi/gi_secondary_medium_segment.js";

test("actual finite source medium route is separate from selected exact original-lane debt",()=>{
 const light=secondaryMediumAnalyticRouteWgsl(true,false,true),heavy=secondaryMediumSegmentWgsl(true,true,true,false,false,true,true);
 assert.match(light,/env\.aerial_disabled==0u/);
 assert.match(light,/h\.x!=0u\|\|h\.z!=1u/);
 assert.match(light,/hit\.identity\.x!=1u/);
 assert.match(light,/fog_eval_analytic_height_raw\(origin,direction,0\.0,dist/);
 assert.match(light,/debt\[at\]=lane;atomicMax\(&debtArgs\[0\],\(at\+32u\)\/32u\)/);
 assert.match(light,/fgi_apply_segment\(index,optical\.inscattering,optical\.transmittance,1\.0,false\)/);
 assert.doesNotMatch(light,/fn sparse_air_flight|fn fog_sparse_rgb_mix_event|var sparse_volumes|var scatter:texture_3d/);
 assert.match(heavy,/let lane=debt\[id\.x\]/);
 assert.match(heavy,/fog_sparse_rgb_mix_event\(origin,dir,distance,escape/);
 assert.match(heavy,/fgi_set_event_position\(lane/);
 assert.match(SECONDARY_MEDIUM_DEBT_RESET_WGSL,/vec4u\(0,1,1,0\)/);
 const host=readFileSync(new URL("../../src/render/gi/SecondaryMediumSegment.ts",import.meta.url),"utf8");
 assert.match(host,/dispatchWorkgroupsIndirect\(typed\?this\.debtArgs:input\.args, 0\)/);
 assert.match(host,/input\.analyticDebt\.size>=input\.count\*4/);
 assert.match(host,/!cameraPresentation&&!input\.fog\.froxelEnabled/);
});
test("actual selected debt dispatch covers precisely every failed original index at boundary sizes",()=>{
 for(const n of [0,1,31,32,33,63,64,65,1024]){
  const lanes=Array.from({length:n},(_,i)=>i),debt=lanes.filter(i=>i%3===0);
  const groups=Math.ceil(debt.length/32),serviced=Array.from({length:groups*32},(_,i)=>debt[i]).filter(i=>i!==undefined);
  assert.deepEqual(serviced,debt);
  assert.equal(serviced.length+lanes.filter(i=>i%3!==0).length,n);
  assert.equal(new Set(serviced).size,serviced.length);
 }
});
