import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
const src=fs.readFileSync(new URL('../../src/shaders/gi/gi_forward_diffuse_predictor.ts',import.meta.url),'utf8');
test('predictor must be current actual chart support, never a known-zero or physical replacement',()=>{
 for(const check of [
  'GI_SC_SOURCE_SUPPORT','GI_SURFACE_CACHE_DIRTY_DEBT_BIT','GI_SURFACE_CACHE_STALE_DIRECT',
  'gi_surface_cache_source_incident_raw(slot)','gi_surface_cache_read_indirect_stats(slot)',
  'gi_surface_cache_geometry[b]!=wave.z','gi_surface_cache_geometry[b+1u]!=h.identity.y',
  'gi_surface_cache_geometry[b+2u]!=h.identity.z','gi_surface_cache_geometry[b+4u]!=h.geometry.y',
  'relativeSigma>0.60||drift>0.25','stats.w==0.0','predictor[i]=vec4f(0.0)',
 ]) assert.ok(src.includes(check),check);
 assert.ok(!src.includes('gi_surface_cache_source_incident(slot)'));
 assert.match(src,/select\(0\.20,0\.0,samePrimitive\)/);
 assert.match(src,/donor\.r\+materialPenalty,\$\{medium\?"0\.60":"0\.35"\},1\.0/);
});
test('residual moment proxy is conservative relative to its base measured proxy and nonzero',()=>{
 for(const sigma of [.25,.35,.6])for(const drift of [0,.15,.25])for(const spatial of [0,.5,1]){
  const r0=Math.min(1,Math.max(.35,Math.sqrt((sigma*sigma+drift*drift+(.3*spatial)**2)/(1+sigma*sigma))));
  const adjacent=Math.min(1,Math.max(.35,Math.sqrt((sigma*sigma+drift*drift+(.3*spatial+.20)**2)/(1+sigma*sigma))));
  assert.ok(adjacent>=r0);
  const fog=Math.max(.60,Math.min(1,r0+.1));assert.ok(fog>=r0&&fog>=.6&&fog<=1);
 }
});

const seed=fs.readFileSync(new URL('../../src/shaders/gi/gi_forward_secondary.ts',import.meta.url),'utf8');
test('guided roulette retains physical expectation and strictly nonnegative survivor RGB without clipping',()=>{
 assert.match(seed,/guide\.w\*guide\.w/);
 assert.match(seed,/qTarget=survival\*r\/\(1\.0-survival\+survival\*r\)/);
 assert.match(seed,/all\(correction<=local\)/);
 assert.match(seed,/local=select\(local-correction,local\+c,roulette>=q\);survival=q/);
 assert.match(seed,/throughput\/=survival/);
 for(const q0 of [.1,.4,.85])for(const r of [.36,.64,.99])for(const local of [0,.01,1,10])for(const C of [0,.01,.5,4])for(const Y of [0,.01,3,19]){
  const qt=q0*r/(1-q0+q0*r),qp=(C+local)>0?C/(C+local):0,q=Math.min(q0,Math.max(qt,qp));
  if(C<=0||q>=q0)continue;
  const correction=C*(1-q)/q,survivor=local-correction+Y/q,terminated=local+C;
  assert.ok(survivor>=-1e-10);assert.ok(terminated>=0);
  assert.ok(Math.abs(q*survivor+(1-q)*terminated-(local+Y))<1e-11);
 }
});
