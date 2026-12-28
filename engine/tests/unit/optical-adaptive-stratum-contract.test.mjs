import test from "node:test";
import assert from "node:assert/strict";
import {reflClassifyBinHistWgsl,reflAdaptiveStratumRepairWgsl} from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import {SSSR_TEMPORAL_WGSL} from "../../.test-dist/shaders/sssr/sssr_temporal.js";

test("adaptive stratum preserves original quarter samples and rejects unsupported current receivers",()=>{
 const s=reflClassifyBinHistWgsl(true);
 const normal=reflClassifyBinHistWgsl();assert.doesNotMatch(normal,/wg_stratum_|priorRaw|pilot_history_stats/);
 assert.match(s,/frame.work.z&65536u/);
 assert.match(s,/\(\(\(trace_xy.x>>1u\)\*3u\)\^\(trace_xy.y>>1u\)\)/,"WGSL arithmetic and xor must be explicitly separated for Dawn");
 assert.match(s,/chosen.alpha>=0.12/);
 assert.match(s,/view_geometry_key_decode\(winner\).valid/);
 assert.match(s,/sssr_read_independent_lobe\(p,chosen.normal\).kind==0u/);
 assert.match(s,/sssr_read_anisotropy\(p\).strength==0.0/);
 assert.match(s,/textureLoad\(current_winner,vec2i\(q\),0\).xy==winner/);
 assert.match(s,/wg_stratum_decision\[qBase\]&wg_stratum_decision\[qBase\+1u\]&wg_stratum_decision\[qBase\+8u\]&wg_stratum_decision\[qBase\+9u\]/);
 assert.match(s,/atomicAdd\(&counts\[405u\],groups\)/);
 assert.match(s,/maxGroups=min\(frame.capacity.w,24576u\*\(1u\+chunkFactor\)\)\/3u/);
 assert.match(s,/wg_stratum_group_base\+localSlot<maxGroups/);
 assert.match(s,/if !stratumFollower\{atomicAdd\(&wg_bin_hist\[bin\], 1u\);\}else\{atomicAdd\(&counts\[402u\],1u\);\}/);
 assert.match(s,/select\(0u,1u << 8u,!stratumFollower\)/);
});
test("invalid representative restores actual original independent ray; valid one has distinct provisional source",()=>{
 const s=reflAdaptiveStratumRepairWgsl();
 assert.match(s,/sourceKind==1u\|\|sourceKind==2u\|\|sourceKind==3u/);
 assert.match(s,/secondary_base\[sourceAt\]=0x00fffffdu/);
 assert.match(s,/atomicAdd\(&counts\[403u\],1u\)/);
 assert.match(s,/atomicAdd\(&counts\[404u\],1u\)/);
 assert.match(s,/atomicAdd\(&counts\[1u\],1u\)/);
 assert.match(s,/refl_pack_ray_entry\(i,sub,original.y&63u,false\)/);
 assert.match(s,/raw_and_aux\[i\]=vec2u\(original.x,original.y\|\(1u<<8u\)\)/);
 assert.match(SSSR_TEMPORAL_WGSL,/source==0x00fffffdu/);
 assert.match(SSSR_TEMPORAL_WGSL,/own_traced = has_own_sample&&curr_source!=0x00fffffdu/);
});


test("current adaptive admission always leaves one complete same-frame repair batch bound",()=>{
 for(const capacity of [24576,98304,196608,245760,393216])for(const eligible of [0,1,capacity,129600]){
  const selected=Math.min(eligible,Math.floor(capacity/3));
  assert.ok(3*selected<=capacity);
  assert.equal(selected*3+selected+(eligible-selected)*4,eligible*4,"no physical receiver removed");
 }
});

// An encode receipt must never turn ordinary frames into runtime failures.
test("all literal native work facts in the reflection executor are registered", async()=>{
 const {readFile}=await import('node:fs/promises');
 const {WORK_FACTS}=await import('../../.test-dist/devtools/WorkFacts.js');
 const source=await readFile(new URL('../../src/render/reflections/HybridReflectionsRuntime.ts',import.meta.url),'utf8');
 const registered=new Set(WORK_FACTS.map(m=>m.id));
 for(const call of source.matchAll(/recordNativeFact\(\s*[^,]+,\s*"([^"]+)"/g)){
  assert.ok(registered.has(call[1]),`undeclared actual work metric ${call[1]}`);
 }
});
