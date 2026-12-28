import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const owner=readFileSync(new URL('../../src/shaders/gi/gi_surface_cache.ts',import.meta.url),'utf8');
const split=readFileSync(new URL('../../src/shaders/gi/gi_surface_cache_cwbvh8.ts',import.meta.url),'utf8');
const dirty=readFileSync(new URL('../../src/shaders/gi/gi_transport_dirty.ts',import.meta.url),'utf8');

// Uniform tangent disk; integrate independently over area rings and azimuth.
// Header E is the exact irradiance perpendicular to the source axis.
function solarMean(tanHalf,nz,nx){
  let sum=0;const nr=256,np=128;
  for(let i=0;i<nr;i++)for(let j=0;j<np;j++){
    const r=tanHalf*Math.sqrt((i+.5)/nr),phi=(j+.5)*2*Math.PI/np;
    const cosTheta=1/Math.sqrt(1+r*r);
    const ndotl=(nz+nx*r*Math.cos(phi))*cosTheta;
    sum+=(1+tanHalf*tanHalf)*cosTheta**3*Math.max(ndotl,0);
  }
  return sum/(nr*np);
}
test('finite solar projected irradiance normalizes the true disk, not an arbitrary center cosine ratio',()=>{
  for(const r of [.00465,.1,.25]){
    assert.ok(Math.abs(solarMean(r,1,0)-1)<1e-7);
    assert.ok(Math.abs(solarMean(r,.8,.6)-.8)<1e-7);
    assert.ok(solarMean(r,0,1)>0);
    assert.ok(solarMean(r,-r*.2,Math.sqrt(1-r*r*.04))>0);
    assert.equal(solarMean(r,-r,Math.sqrt(1-r*r)),0);
  }
});
test('broad and exact current world owners select the same finite source and preserve independent reference',()=>{
  assert.match(owner,/gi_clf_solar_proposal\(cellKey,gi_surface_cache_frame_control\.frameIndex\)/);
  assert.match(split,/gi_clf_solar_proposal\(cellKey,gi_sc_frame_control\.frameIndex\)/);
  assert.match(split,/normalize\(sampledSolar\)/);
  assert.match(split,/useExactCwbvhSun&&!finiteDisk/);
  assert.match(owner,/projectedSolar\.xyz,spectral/);
  assert.match(owner,/4096u,spectral/);
  assert.match(owner,/gi_sc_broad_light_t\(geom\.position,source\.xyz,sourceDistance\)/);
  assert.match(split,/let source=bitcast<vec4f>\(vec4u\(gi_sc_sorted_indices\[directAt\]/);
});
test('far lateral caster remains in dirty solar disk support',()=>{
  const r=.00465,axial=200,centerLateral=.8;
  assert.ok(centerLateral>.25);
  assert.ok(centerLateral<.25+(axial+.25)*r);
  assert.match(dirty,/maxAxial\+\.25,0\.0\)\*tanHalf/);
  assert.match(owner,/gi_transport_dirty_sun_disk\(geometryNow\.position/);
});
