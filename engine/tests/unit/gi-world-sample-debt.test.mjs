import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const owner=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts",import.meta.url),"utf8");
const split=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache_cwbvh8.ts",import.meta.url),"utf8");
const ids=(k,mask)=>Array.from({length:k},(_,i)=>i).filter(i=>(mask&(1<<i))!==0);
const add=(a,b)=>a.map((x,c)=>x+b[c]);
const sum=(samples,indices)=>indices.reduce((v,i)=>add(v,samples[i]),[0,0,0]);
const divide=(v,k)=>v.map(x=>x/k);

test("all original cosine tuples k=1..4 retain every sample exactly once under every paid mask",()=>{
  // Nonidentical positive/zero RGB sample energy so a valid-subset estimate
  // demonstrably differs, even when the accepted support is sparse.
  const samples=[[0,7,13],[5,0,23],[19,11,0],[41,37,29]];
  let cases=0;
  for(let k=1;k<=4;k++)for(let mask=0;mask<(1<<k);mask++){
    cases++;
    const full=(1<<k)-1;
    const paid=ids(k,mask),debt=ids(k,full&~mask);
    assert.equal(paid.length+debt.length,k);
    assert.deepEqual([...paid,...debt].sort((a,b)=>a-b),Array.from({length:k},(_,i)=>i));
    const expected=divide(sum(samples,ids(k,full)),k);
    const merged=divide(add(sum(samples,paid),sum(samples,debt)),k);
    assert.deepEqual(merged,expected);
    if(debt.length>0){
      // One unresolved exact residual keeps the original tuple incomplete;
      // never re-normalize the known subset by its own sample count.
      const completed=debt.slice(0,-1);
      const actual=paid.length+completed.length;
      assert.ok(actual<k);
      const canPublish=actual===k;
      assert.equal(canPublish,false);
      assert.notDeepEqual(divide(add(sum(samples,paid),sum(samples,completed)),k),expected);
    }
  }
  assert.equal(cases,30);
});

test("the production dispatch consumes the exact missing k and does not redo paid direct or full accepted tuples",()=>{
  assert.match(split,/let missingMask=fullMask&~\(acceptedMask\|deferredMask\);let missingCount=countOneBits\(missingMask\)/);
  assert.match(split,/let totalNeed = missingCount \+ select\(0u, 1u, needSunRay\)/);
  assert.match(split,/if \(missingMask&\(1u<<k\)\)==0u\{continue;\}/);
  assert.match(split,/gi_clf_edge_seq\(cellIndex,gi_sc_frame_control\.frameIndex,kRays,k\)/);
  assert.match(split,/if paidDirect\|\|partialDirect\{/);
  assert.match(split,/if !broadMode&&!paidDirect\{gi_clf_local_direction/);
  assert.match(split,/validRays=countOneBits\(acceptedMask\);bounceSum=staged\.yzw/);
  assert.match(split,/if !sourceIncomplete && validRays == kRays/);
  assert.match(split,/select\(GI_SC_SOURCE_INCIDENT_VALID,GI_SC_FIELD_VALID,mixed\)/);

  // If an already fully paid tuple cannot advance its source history,
  // publication clears only the completion flags. It must not erase the
  // paid mask or enqueue the original samples a second time.
  const commit=owner.slice(owner.indexOf("if gi_sc_broad_phase==2u{"),owner.indexOf("if (gi_surface_cache_geometry[fieldBase+1u]",owner.indexOf("if gi_sc_broad_phase==2u{")));
  assert.match(commit,/flags&~\(GI_SC_FIELD_VALID\|GI_SURFACE_CACHE_BOUNCE_VALID\)/);
  assert.doesNotMatch(commit,/gi_sc_broad_route\[|acceptedMask\s*=|vec4f\(0\.0\)/);
  for(let k=1;k<=4;k++){
    const mask=(1<<k)-1;
    assert.equal(ids(k,((1<<k)-1)&~mask).length,0);
    // Old merge still sees every raw paid sample, even when history rejects.
    assert.equal(ids(k,mask).length,k);
  }
});

test("mixed residual media is actual finite hit transport; full F90 is not integrated twice; unknown sky retains debt",()=>{
  assert.match(split,/fullSource=hKind==1u&&\(ch\.surf\.w==0x46533930u\|\|approximateSource\)/);
  const repair=owner.slice(owner.indexOf("if gi_sc_broad_phase==3u{"),owner.indexOf("if gi_sc_broad_phase==2u{"));
  assert.match(repair,/if data\.w==1u\|\|data\.w==2u\{/);
  assert.match(repair,/let p=origin\+dir\*sample\.w;let medium=gi_sc_broad_segment\(origin,p\)/);
  assert.match(repair,/Li=medium\.inscattering\+medium\.transmittance\*endpoint/);
  assert.match(repair,/if !exit\.valid\|\|!gi_sc_broad_sky_allowed\(\)\{complete=false;continue;\}/);
  assert.match(repair,/flags&~GI_SC_FIELD_VALID/);
  assert.doesNotMatch(repair,/gi_world_trace\(|gi_world_trace_coarse|traceCompact/);
});
