import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {packRefractiveCausticsParams,REFRACTIVE_CAUSTICS_MAX_EMITTERS,REFRACTIVE_CAUSTICS_HEADER_WORDS,REFRACTIVE_CAUSTICS_EMITTER_WORDS,refractiveCausticsSplatWgsl,refractiveCausticsTraceAlphaWgsl,refractiveCausticsJacobianSplatWgsl} from "../../.test-dist/shaders/lighting/refractive_caustics.js";
const emitter={origin:[0,0,0],cellMeasure:1,basisU:[1,0,0],spanU:1,basisV:[0,1,0],spanV:1,basisDir:[0,0,1],maxTraceOrRangeM:0.125,radiometry:[1e-8,0,0],isPunctual:true};
const input={viewProjection:new Float32Array(16),inverseViewProjection:new Float32Array(16),preExposure:1,width:16,height:16,gridDim:48};
test("caustic private emitter ABI refuses prefix truncation and preserves positive source measure/range",()=>{
  const sourceIdentity=[97,0x12345678,2,1],casterIdentity=[8,73,51,13];
  const packed=packRefractiveCausticsParams({...input,sourceJobBase:64,sourceLease:83,emitters:[{...emitter,sourceIdentity,casterIdentity},emitter]});
  const words=new Uint32Array(packed),offset=REFRACTIVE_CAUSTICS_HEADER_WORDS;
  assert.equal(words[44],64);assert.equal(words[45],83);
  assert.deepEqual(Array.from(words.slice(offset+48,offset+52)),sourceIdentity);
  assert.deepEqual(Array.from(words.slice(offset+52,offset+56)),casterIdentity);
  assert.deepEqual(Array.from(words.slice(offset+REFRACTIVE_CAUSTICS_EMITTER_WORDS+48,offset+REFRACTIVE_CAUSTICS_EMITTER_WORDS+52)),[0xffffffff,0,0xffffffff,0]);
  assert.equal(new Uint32Array(packed)[41],2);
  assert.equal(new Float32Array(packed)[REFRACTIVE_CAUSTICS_HEADER_WORDS+15],0.125);
  assert.ok(new Float32Array(packed)[REFRACTIVE_CAUSTICS_HEADER_WORDS+16]>0);
  assert.throws(()=>packRefractiveCausticsParams({...input,emitters:Array(REFRACTIVE_CAUSTICS_MAX_EMITTERS+1).fill(emitter)}),/refusing truncated publication/);
});
test("caustic ordinary and alpha tracing use current world reach instead of metre cutoff and keep nonzero source flux",()=>{
  for(const w of [refractiveCausticsSplatWgsl(),refractiveCausticsTraceAlphaWgsl()]){
    assert.match(w,/let root=shi_load_top\(1u\)/);
    assert.equal((w.match(/q_tmax = caustics_world_reach\(q_o\);/g)||[]).length,3);
    assert.match(w,/max\(init_flux.r, max\(init_flux.g, init_flux.b\)\) <= 0.0/);
    assert.doesNotMatch(w,/q_tmax = (12\.0|2\.5|6\.5);/);
  }
});

test("rect caustic emission retains Le and source plane plus actual measure in both producers",()=>{
  const rect={...emitter,rectRightHalf:[2,0,0],rectUpHalf:[0,1,0],rectNormal:[0,0,1],rectTwoSided:true,rectSmoothM2:1.5,sourceRangeM:20};
  const packed=packRefractiveCausticsParams({...input,emitters:[rect],sampleSeed:97});
  const f=new Float32Array(packed),u=new Uint32Array(packed),offset=REFRACTIVE_CAUSTICS_HEADER_WORDS;
  assert.equal(u[43],97);assert.deepEqual(Array.from(f.slice(offset+36,offset+48)),[2,0,0,1.5,0,1,0,20,0,0,1,2]);
  // Four equal source strata each evaluate the whole direction lattice.
  const grid=96,area=8,tangentMeasure=2.25;
  assert.equal(4*(grid/2)**2*(area*tangentMeasure/grid**2),area*tangentMeasure);
  for(const w of [refractiveCausticsSplatWgsl(),refractiveCausticsTraceAlphaWgsl()]){
    assert.match(w,/caustics_rect_stratum/);assert.match(w,/area\*cos_emit\*d_omega/);
    assert.match(w,/let to_em = caustics_source_origin/);
  }
});


test("ordinary and settled alpha deposit retain fractional light and reject overflow",()=>{
  for(const w of [refractiveCausticsSplatWgsl(),refractiveCausticsJacobianSplatWgsl()]){
    assert.match(w,/caustics_round_up\(val-whole,seed\)/);
    assert.match(w,/atomicCompareExchangeWeak\(&caustic_accum\[dst\],prev,prev\+q\)/);
    assert.match(w,/prev>0xffffffffu-q/);
    assert.match(w,/if cos_recv<=0.0/);
    assert.doesNotMatch(w,/268435455.0/);
  }
});
