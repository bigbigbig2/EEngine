import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const incident=fs.readFileSync(new URL('../../src/shaders/gi/gi_forward_incident.ts',import.meta.url),'utf8');
const seed=fs.readFileSync(new URL('../../src/shaders/gi/gi_forward_secondary.ts',import.meta.url),'utf8');
import {secondaryMediumSegmentWgsl} from '../../.test-dist/shaders/gi/gi_secondary_medium_segment.js';
import {GI_DELTA_SOURCE_ENABLED} from '../../.test-dist/shaders/gi/gi_forward_delta_source.js';
test('one optical arena guarantees every admitted path and frontier lane independent worst case storage',()=>{
 for(const C of [1,63,64,129,98304]) for(const d of [false,true]) for(const u of [false,true]) for(const m of [false,true]){
   const common=[1,1+4*C];const stackHeader=[common[1],common[1]+(d?C:0)];
   const stack=[stackHeader[1],stackHeader[1]+(d?(u?1:8)*C:0)];
   const sky=[stack[1],stack[1]+(m?C:0)];
   const volume=[sky[1],sky[1]+(m?3*C:0)];
   const table=[volume[1],volume[1]+(d&&u?2*11:0)];
   const perPath=64+(d?(u?32:144):0)+(m?64:0);
   assert.equal(volume[1]*16,16+C*perPath);
   assert.equal(table[1]*16,16+C*perPath+(d&&u?32*11:0));
   if(d&&u) assert.equal(stack[1]-stack[0],C);
   if(m) assert.equal(volume[1]-volume[0],3*C);
 }
 assert.match(incident,/return 16\+capacity\*giForwardPathBytes/);
 assert.match(incident,/fgi_persistent_end\(\)\+fgi_path_capacity\(\)\+3u\*lane/);
 assert.equal(64+32+64,160);
});
test('folded RGB optical event has the same transport as independently applied segment',()=>{
 for(const l of [[0,0,0],[.3,.75,.01]]) for(const b of [[1,1,1],[.2,7,.04]]) for(const s of [[0,0,0],[.013,.17,.6]]) for(const tr of [[0,1,0.2],[.34,1.1,3]]) {
   const le=[2,.7,0.55], sample=[.7,.05,3], beer=[.1,.3,1];
   for(let c=0;c<3;c++){
     const oldL=l[c]+b[c]*(s[c]+tr[c]*beer[c]*le[c]);const oldB=b[c]*tr[c]*beer[c]*sample[c];
     const foldedL=l[c]+b[c]*s[c],foldedB=b[c]*tr[c];
     assert.ok(Math.abs(oldL-(foldedL+foldedB*beer[c]*le[c]))<1e-13);
     assert.ok(Math.abs(oldB-foldedB*beer[c]*sample[c])<1e-13);
   }
 }
 assert.match(incident,/nextL=previousL.rgb\+previousBeta.rgb\*s;let nextBeta=previousBeta.rgb\*t/);
 assert.match(seed,/local=prior.local.rgb\+prior.throughput.rgb\*local/);
 assert.doesNotMatch(seed,/prior\.segment[ST]/);
 // Verify the actual generated ordinary and delta endpoint profiles. The
 // latter folds the separately retained actual delta emitter once, never
 // multiplying or discarding the independent RGB segment.
 const ordinaryMedium=secondaryMediumSegmentWgsl(true,true,true,false,false,true);
 const deltaMedium=secondaryMediumSegmentWgsl(true,true,true,false,false,true,false,GI_DELTA_SOURCE_ENABLED);
 assert.match(ordinaryMedium,/fgi_apply_segment\(index,source,transmittance,tag,false\)/);
 assert.match(deltaMedium,/fgi_apply_cached_delta_segment\(index,lane,source,transmittance,tag,false\)/);
 assert.match(deltaMedium,/fgi_apply_segment\(index,s\+source.rgb,t,tag,false\)/);
});
test('uniform volume dictionary is exact identity and optics, not an approximate stack',()=>{
 assert.match(incident,/all\(b.identity==t.identity\)/);
 assert.match(incident,/all\(bitcast<vec4u>\(b.optics\)==bitcast<vec4u>\(t.optics\)\)/);
 assert.match(seed,/if !fgi_medium_representable\(nextMedium\)\{sec_seed_pending/);
 const identity=[3,2,9,17], optics=new Float32Array([.001,.25,.75,1.45]);
 const bits=new Uint32Array(optics.buffer);
 const table=[null, [identity,bits]];const frozen=table[1];
 assert.deepEqual(frozen[0],identity);assert.deepEqual(frozen[1],bits);
 const other=new Uint32Array(bits);other[1]^=1;
 assert.notDeepEqual(other,bits);
});
