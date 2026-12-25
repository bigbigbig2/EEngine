import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";

// Test the exact shader source without requiring a shared .test-dist rebuild.
// The GPU q6 replay separately exercises its real PCSS producer and consumers.
const source=fs.readFileSync(new URL("../../src/shaders/vsm/vsm_local_sampling.ts",import.meta.url),"utf8");
const f=Math.fround;
const clamp=(x,lo,hi)=>Math.min(hi,Math.max(lo,x));

test("R2.09 PCSS integer depth addresses preserve the virtual texel under atlas relocation",()=>{
  // Actual q6 GPU replay: same virtual face4/mip3/page(2,3), same
  // reconstructed receiver, tap local x=32.9999351501465, y=4.17473316192627.
  // Atlas-origin addition selected local 32 at x1344 but 33 at x3392/2432.
  const x=f(32.9999351501465),y=f(4.17473316192627);
  const legacy=(origin,local,stride=64)=>Math.trunc(clamp(f(origin+local),origin+.5,origin+stride-.5))-origin;
  const fixed=(origin,local,stride=64,border=0)=>Math.trunc(origin)-border+Math.trunc(clamp(f(local+border),.5,stride-.5));
  assert.equal(legacy(1344,x),32);
  assert.equal(legacy(3392,x),33,"negative control: large immutable static slot rounds across integer");
  assert.equal(legacy(2432,x),33,"negative control: paired composite slot rounds across integer");
  for(let slot=0;slot<128;slot++){
    const origin=slot*64;
    assert.equal(fixed(origin,x)-origin,32);
    assert.equal(fixed(origin,y)-origin,4);
    // Near/far clamp, interior exact integer and the preceding representable float.
    for(const [local,expected] of [[-4,0],[.5,0],[32,32],[f(32-2**-19),31],[63.5,63],[80,63]])
      assert.equal(fixed(origin,local)-origin,expected);
  }
  // Explicit border arithmetic is equivalent to original geometric clamp.
  for(const [local,expected] of [[-10,0],[-1,1],[0,2],[1,3],[64,66],[80,67]])
    assert.equal(fixed(640+2,local,68,2)-640,expected);
});

test("R2.09 all PCSS integer lookups use local-first addressing, hardware PCF remains unchanged",()=>{
  assert.match(source,/fn local_vsm_depth_coord\(origin: vec2f, page_local: vec2f\) -> vec2i/);
  assert.match(source,/let local = clamp\(page_local \+ vec2f\(border\), vec2f\(0\.5\), vec2f\(f32\(LOCAL_VSM_SLOT_STRIDE\) - 0\.5\)\);/);
  assert.match(source,/return vec2i\(origin\) - vec2i\(i32\(LOCAL_VSM_BORDER\)\) \+ vec2i\(local\);/);
  assert.equal((source.match(/textureLoad\(vsm_atlas_depth, local_vsm_depth_coord\(origin, page_texel\), 0\)/g)??[]).length,2,"both centre reads");
  assert.match(source,/textureLoad\(vsm_atlas_depth, local_vsm_depth_coord\(origin, target_local\), 0\)/);
  assert.match(source,/select\(vec2i\(tr\.xy\), local_vsm_depth_coord\(origin, target_local\), tr\.w < 0\.0\)/);
  assert.match(source,/if \(load_depth_texel\) \{\s*return vec4f\(vec2f\(local_vsm_depth_coord\(n_origin, n_local\)\), adj_ref, d_ratio\);/);
  assert.doesNotMatch(source,/textureLoad\(vsm_atlas_depth, vec2i\(clamp\((?:center_texel|origin \+ target_local)/);
  assert.match(source,/return vec4f\(clamp\(n_origin \+ n_local, n_min, n_max\), adj_ref, d_ratio\);/);
  assert.match(source,/return textureSampleCompareLevel\(vsm_atlas_depth, vsm_local_compare_sampler, uv, ref_depth\);/);
});
