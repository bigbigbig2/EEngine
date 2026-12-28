import test from 'node:test';
import assert from 'node:assert/strict';
import {planTransportDomain} from '../../.test-dist/render/gi/TransportDomainPlan.js';
import {giCompactFactArenaLayout} from '../../.test-dist/shaders/gi/gi_scene_query.js';
import {giCompactMaterialArenaLayout} from '../../.test-dist/shaders/gi/gi_scene_material.js';
import {giForwardPathArenaBytes} from '../../.test-dist/shaders/gi/gi_forward_incident.js';
import {GI_F90_COMPACT_WGSL,GI_F90_RANGE_ARGS_WGSL,giF90CompactWgsl} from '../../.test-dist/shaders/gi/gi_source_exact_fallback.js';
test('all current requests covered exactly once, independently of GPU actual count',()=>{
 for(const [upper,admitted,alignment] of [[1040640,1040640,1],[1040640,98304,1],[220289,98304,64],[1,64,64],[0,16,1]]){
  const p=planTransportDomain(upper,admitted,alignment);let next=0;
  for(const r of p.ranges){assert.equal(r.base,next);assert.ok(r.count>0&&r.count<=p.capacity);next+=r.count;}
  assert.equal(next,upper);assert.equal(p.mode,p.ranges.length<=1?'whole-domain':'bounded-exact-fallback');
 }
 assert.throws(()=>planTransportDomain(20,63,64),RangeError);
});
test('new full source storage keeps physical worst-case extension capacity and actual stack table',()=>{
 const cap=1040640, hit=giCompactFactArenaLayout(cap,256),mat=giCompactMaterialArenaLayout(cap,cap),path=giForwardPathArenaBytes(cap,true,true,true,11);
 assert.equal(hit.factBytes,80*cap);assert.equal(hit.geometricBytes,16*cap);
 assert.equal(mat.extensionBytes,96*cap);assert.equal(path,16+160*cap+32*11);
 assert.ok(hit.bytes<192*cap&&path<304*cap);assert.equal(mat.capacity,cap);
});
test('GI fallback dispatch and compact map maintain actual GPU source count and unchanged source IDs',()=>{
 assert.match(GI_F90_RANGE_ARGS_WGSL,/upper=min\(cfg\[0\]\.x,counts\[0\]\)/);
 assert.match(GI_F90_RANGE_ARGS_WGSL,/count=min\(cfg\[1\]\.y,upper-min\(upper,cfg\[1\]\.x\)\)/);
 assert.match(GI_F90_COMPACT_WGSL,/let i=cfg\[1\]\.x\+id\.x/);
 assert.match(GI_F90_COMPACT_WGSL,/sourceMap\[lane\]=vec4u\(i\|/);
});

test('current canonical GI fact handoff never inherits a stale lane marker',()=>{
 const source=giF90CompactWgsl(true);assert.match(source,/compactFacts\[dst\+19u\]=0u/);
 assert.match(source,/originalRay.originNear.xyz==ray.origin/);assert.match(source,/originalRay.directionFar.xyz==ray.direction/);
 assert.match(source,/sourceFacts\[src\+2u\]!=material/);assert.match(source,/sourceFacts\[src\+8u\]!=hits\[i\].info.z/);
 assert.match(source,/compactFacts\[dst\+19u\]\|=0x40000000u/);assert.doesNotMatch(giF90CompactWgsl(false),/source_prefill/);
});
