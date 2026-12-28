import {readFileSync} from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import {giReceiverScheduleBytes,giReceiverScheduleWgsl} from "../../.test-dist/shaders/gi/gi_receiver_atlas.js";
import {GI_SURFACE_CACHE_LOOKUP_WGSL} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {giReceiverCurrentOnlyWgsl} from "../../.test-dist/shaders/gi/gi_receiver_current.js";

// Independent f32 boundary model of the private scheduler. This is a quota
// algebra proof, not a GPU result or permission to change physical history.
function plan(demand,cap,reset=false){
 const f=Math.fround,total=demand.reduce((a,b)=>a+b,0),part=reset?0:Math.min(total,cap),spare=cap-part;
 let before=0,end=0,used=0;
 const cut=n=>n===0?0:n>=total?part:Math.min(part,Math.floor(f(f(f(n)/f(total))*f(part))));
 for(let g=0;g<demand.length;g++){
  const base=g*Math.floor(spare/demand.length)+Math.min(g,spare%demand.length)+(part?cut(before):0);
  const next=before+demand[g],size=Math.floor(spare/demand.length)+Number(g<spare%demand.length)+(part?cut(next)-cut(before):0);
  assert.equal(base,end);assert.ok(size>=0);end=base+size;used+=Math.min(size,demand[g]);before=next;
 }
 assert.equal(end,cap);return used;
}
test("GI measured fine demand reserves disjoint capacity and retains cold-start fairness",()=>{
 const concentrated=Array.from({length:2040},(_,i)=>i<480?192:0);
 assert.equal(plan(concentrated,960),960);assert.equal(plan(concentrated,960,true),480);
 assert.equal(plan(Array(2040).fill(1),131071),2040);assert.equal(plan(Array(2040).fill(0),960),0);
 for(let k=1;k<512;k++)plan(Array.from({length:(k*127)%8192+1},(_,i)=>(i*177+k*31)%193),(k*8191)%131072,k%11===0);
 assert.equal(giReceiverScheduleBytes(960,540),4*(4+3*2040));
 assert.match(giReceiverScheduleWgsl(),/atomicStore\(&counts\[4u\+groups\+2u\*g\],base\)/);
});
test("GI current-only resolver has explicit shared fact qualification and direct oracle path",()=>{
 const shared=giReceiverCurrentOnlyWgsl(true),direct=giReceiverCurrentOnlyWgsl();
 assert.match(shared,/wg_p_spill_ready=u32\(eligible\)/);
 assert.match(shared,/let useProbeLds=wg_p_spill_ready!=0u/);
 assert.match(shared,/workgroupBarrier\(\)/);
 assert.doesNotMatch(direct,/wg_p_spill_ready|gi_receiver_current_preload/);
});

test("GI external positive-bounce qualification uses actual paid service, not seed weight",()=>{
 const text=GI_SURFACE_CACHE_LOOKUP_WGSL;
 const witness=text.slice(text.indexOf("fn gi_sc_has_current_indirect("),text.indexOf("fn gi_sc_service_request("));
 assert.match(witness,/GI_SURFACE_CACHE_DIRTY_DEBT_BIT/);
 assert.match(witness,/gi_sc_service_read\(slot\)&255u\)>0u/);
 const probe=text.slice(text.indexOf("fn gi_world_radiance_probe_ex("),text.indexOf("fn gi_world_radiance_probe_bilinear_only("));
 assert.match(probe,/any\(albedos.bounce>vec3f\(0.0\)\)&&!gi_sc_has_current_indirect\(slot\)/);
 const internal=text.slice(text.indexOf("fn gi_world_radiance_core("),text.indexOf("fn gi_world_radiance_ex("));
 assert.doesNotMatch(internal,/gi_sc_has_current_indirect/);
});


test("selected exact world product never publishes cold legacy or pays an unencoded service tick",()=>{
 const src=name=>readFileSync(new URL(`../../src/render/gi/${name}.ts`,import.meta.url),"utf8");
 const renderer=src("GiRenderer"),world=src("GiSurfaceCache"),screen=src("GiScreenProbes");
 assert.match(renderer,/\(!cwbvhAllowed \|\| activeUseCwbvh8\) &&/);
 assert.match(renderer,/preferCwbvh8: this.resolveWorldMode\(input\) !== "sdf"/);
 assert.match(world,/else if \(!wantsSplit && !input.sourceExact && legacyPipes !== undefined\)/);
 assert.match(world,/const paidStep=\(\)=>\{this.stepsSinceClear\+\+;\}/);
 assert.equal([...world.matchAll(/this.stepsSinceClear\+\+/g)].length,1);
 assert.match(screen,/\(wantsCwbvh8\|\|withWpo\|\|partial\)&&!cwbvh8Active\)return false/);
 assert.match(screen,/!wantsCwbvh8 && !input.sourceExact && sdfWorldPipe/);
});


test("actual GI source qualification enables minimal closure counters independently of diagnostic capture",()=>{
 const host=readFileSync(new URL("../../src/render/gi/GiSourceExactFallback.ts",import.meta.url),"utf8");
 const shader=readFileSync(new URL("../../src/shaders/gi/gi_source_exact_fallback.ts",import.meta.url),"utf8");
 assert.match(host,/const qualification=transport.gpuQualificationCommandId===command.id/);
 assert.match(host,/const receiptFlags=Number\(capture\)\|\(Number\(qualification\)<<1\)/);
 assert.match(host,/Number\(d.domain==="screen"\),receiptFlags/);
 assert.match(host,/\(batch\?4:0\)/);
 assert.match(host,/cfgFor=\(d:GiSourceExactDomain\)=>batch&&d.domain==="screen"\?own.cfgScreen:own.cfg/);
 assert.match(host,/command.copyBufferToBuffer\(cfg.buffer,cfg.offset,cfgFor\(d\),0,32\)/);
 assert.match(shader,/if \(cfg.w&1u\)==0u\|\|observationOnly\{return;\}/);
 assert.match(shader,/if \(cfg.w&15u\)!=0u\{atomicAdd\(&receipt\[source_receipt_word\(4u\)\],1u\);\}/);
 assert.match(shader,/if !observationOnly&&\(cfg.w&15u\)!=0u\{atomicAdd\(&receipt\[source_receipt_word\(5u\)\],1u\);\}/);
 assert.match(shader,/if required&&\(\(cfg\[0\].w&15u\)!=0u\)\{atomicAdd\(&receipt\[source_receipt_word\(0u\)\],1u\);\}/);
 assert.match(shader,/fn source_receipt_word\(i:u32\)->u32 \{return i\+select\(0u,36u,\(cfg.w&4u\)!=0u&&cfg.z!=0u\);\}/);
 assert.match(shader,/fn source_unsupported_boundary\(\)\{[\s\S]*?atomicAdd\(&receipt\[source_receipt_word\(0u\)\],1u\);atomicAdd\(&receipt\[source_receipt_word\(5u\)\],1u\)/);
});
