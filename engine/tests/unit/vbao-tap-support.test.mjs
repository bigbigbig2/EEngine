import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const ao=fs.readFileSync(new URL("../../src/shaders/ao/inline_vbao.ts",import.meta.url),"utf8");
const composition=fs.readFileSync(new URL("../../src/shaders/opaque_deferred_lighting.ts",import.meta.url),"utf8");
test("VBAO scalar and bent fallback admit the same strictly positive physical tap weights",()=>{
  const weight=(wx,wy,z,n)=>{
    const wz=Math.max(0,1-Math.abs(z-1)/.1),wn=Math.max(0,1-1.35*(Math.abs(n[0])+Math.abs(n[1])));
    return wx*wy*wz*wn*wn;
  };
  assert.equal(weight(.5,.5,1,[1,1]),0);
  assert.equal(weight(0,1,1,[0,0]),0);
  assert.equal(weight(.5,.5,1.2,[0,0]),0);
  assert.equal(weight(.5,.5,1,[0,0]),.25);
  assert.match(ao,/let w = wx \* wy \* wz \* wn;\s*if \(w > 0\.0\) \{\s*if \(w > best_w\)/);
  assert.doesNotMatch(ao,/wx \* wy \* wz \* \(wn \+ 1\.0e-4\)/);
  assert.match(composition,/let vp_w = vp_sw \* vp_wz \* vp_wn;\s*if \(vp_w > 0\.0\) \{\s*if \(vp_w > vbao_best_w\)/);
  assert.doesNotMatch(composition,/vp_sw \* vp_wz \* \(vp_wn \+ 1\.0e-4\)/);
});
test("production AO reconstruction does not substitute an unsupported GI winner or nearest opposite normal sun packet",()=>{
  assert.match(composition,/select\(0xffffffffu, vbao_best_pkt\.y & 0xffffu, vbao_best_w > 0\.0\),\s*!revert_vbao/);
  assert.match(composition,/AO's physical receiver support is independent/);
  assert.match(composition,/sun_vp_ok =[^;]+&& sun_vp_n > 0\.0/);
});
