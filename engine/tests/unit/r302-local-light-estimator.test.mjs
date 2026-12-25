import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {localLightId,localLightTileSliceUnionCpu,LOCAL_LIGHT_MAX_ADMITTED} from "../../.test-dist/gpu/GpuLocalLightWorkAbi.js";
import {megaLightsDiscreteTicketsCpu,megaLightsV2StochRayGenWgsl,megaLightsV2ShadeLitStochWgsl,megaLightsV2DetDirectWgsl} from "../../.test-dist/shaders/lighting/megalights_v2.js";
const source=p=>fs.readFileSync(new URL("../../src/"+p,import.meta.url),"utf8");
function mapPublication(n){
  // 0/256, 1/257, same slot across kinds, and the final true positive.
  const keys=[localLightId(0,0),localLightId(256,0),localLightId(1,0),localLightId(257,0),localLightId(0,1),localLightId(0,2)];
  for(let i=keys.length;i<n;i++)keys.push(localLightId(i+1024,i%3));
  return keys.slice(0,n);
}
test("R3.01c/R3.02 full typed publication and exact sparse repeated ordinal union",()=>{
  for(const n of [0,1,8,9,24,25,64,65,128,129,256,LOCAL_LIGHT_MAX_ADMITTED]){
    const all=mapPublication(n),global=Array.from({length:n},(_,i)=>i).filter(i=>i%5===0),slice0=Array.from({length:n},(_,i)=>i).filter(i=>i%5!==0),slice1=slice0.slice().reverse();
    const ids=Uint32Array.from([...all,...global,...slice0,...slice1]);
    const lookups=[{offset:0,count:slice0.length},{offset:slice0.length,count:slice1.length}];
    for(const mode of [1,2]){
      const out=localLightTileSliceUnionCpu({ids,mode,admitted:n,allOffset:0,globalOffset:n,globalCount:global.length,indicesOffset:n+global.length,lookups,tileX:0,tileY:0,tilesX:1,tilesY:1,sliceMask:3});
      assert.equal(out.overflow,false);
      assert.deepEqual([...out.tuples].sort((a,b)=>a-b),all.slice().sort((a,b)=>a-b));
    }
  }
});
test("R3.02a exact discrete interval supports all positive weights and actual f32 compensation",()=>{
  for(const n of [1,8,9,24,25,64,65,128,129,256,8192,LOCAL_LIGHT_MAX_ADMITTED]){
    const weights=Array.from({length:n},(_,i)=>i===n-1?1.0e-30:i%7===0?-1:1+i/100);
    const tickets=megaLightsDiscreteTicketsCpu(weights),total=tickets.reduce((s,v)=>s+v,0);
    assert.ok(total<=16777215);
    assert.ok(tickets[n-1]>0);
    let start=0,expected=0;
    for(let i=0;i<n;i++){
      if(weights[i]<0){assert.equal(tickets[i],0);continue;}
      const w=tickets[i];assert.ok(w>0);assert.ok(start+w>start);
      const inv=Math.fround(total/w);
      const bits=new Uint32Array(new Float32Array([inv]).buffer)[0];
      const decoded=new Float32Array(new Uint32Array([bits]).buffer)[0];
      assert.equal(decoded,inv);
      assert.ok(Math.abs(w/total*decoded-1)<1e-7);
      expected+=(w/total)*(decoded*(i+1));
      start+=w;
    }
    assert.equal(start,total);
    const truth=weights.reduce((sum,w,i)=>sum+(w>=0?i+1:0),0);
    assert.ok(Math.abs(expected-truth)<=truth*1e-7);
    const tail=megaLightsDiscreteTicketsCpu(Array(n-1).fill(-1).concat(1e-30));
    assert.equal(tail[n-1],tail.reduce((a,b)=>a+b,0));
  }
  const rare=megaLightsDiscreteTicketsCpu(Array(8192).fill(1)),sum=rare.reduce((a,b)=>a+b,0);
  assert.equal(sum/rare[8191],8192); // exact 1/8192, not an old 4096 cap.
  const tiny=megaLightsDiscreteTicketsCpu([1,1e-30]);
  assert.ok(tiny.reduce((a,b)=>a+b,0)/tiny[1]>65504);
  assert.equal(megaLightsDiscreteTicketsCpu([0])[0]>0,true,"representable zero proposal mass with unproven zero physical support");
});
test("R3.02 actual producer and generated shaders use full ordinal membership + identical ticket/compensation representation",()=>{
  const abi=source("gpu/GpuLocalLightWorkAbi.ts"),prod=source("shaders/local_light_work.ts");
  assert.match(prod,/atomicStore\(&output\[32u \+ atomicLoad\(&output\[9\]\) \+ slot\], light\)/);
  assert.match(prod,/publication ordinal/);
  assert.match(abi,/all_tuple\(\$\{prefix\}_cluster_ordinal/);
  for(const compact of [false,true]){
    const ray=megaLightsV2StochRayGenWgsl(compact);
    assert.match(ray,/wg_seen_bits: array<atomic<u32>, 512>/);
    assert.match(ray,/local_light_cluster_ordinal/);
    assert.match(ray,/stoch_n > 128u/);
    assert.match(ray,/f32\(tile_total\)\/f32\(w\)/);
    assert.match(ray,/bitcast<u32>\(st_inv_pdf\)/);
    assert.doesNotMatch(ray,/min\(atomicLoad\(&wg_stoch_cnt_a\), 128u\)|tuple & 255u|4096\.0|pack2x16float\(vec2f\(st_inv_pdf/);
    for(const [rect,punctual] of [[true,true],[true,false],[false,true]])for(const wave of [false,true]){
      const sh=megaLightsV2ShadeLitStochWgsl(compact,rect,punctual,wave);
      assert.match(sh,/let st_inv_pdf = bitcast<f32>\(req.w\)/);
      assert.match(sh,/ml_ray_req\[half_idx\]\.w = st_packed_s/);
      assert.equal((sh.match(/let pixel_s1 = closure_pool_load_slab1\(pixel\)/g)||[]).length,1);
      assert.match(sh,/deferred_local_requires_extended_from_s1\(rt2_px.y, pixel_s1\)/);
    }
  }
  for(const rect of [true,false]){
    const d=megaLightsV2DetDirectWgsl(false,rect);
    assert.equal((d.match(/let pixel_s1 = closure_pool_load_slab1\(pixel\)/g)||[]).length,1);
    assert.match(d,/if extended \{ ml_eval_brdf_direct/);
    assert.match(d,/else \{ ml_eval_brdf_standard_fast/);
  }
});
