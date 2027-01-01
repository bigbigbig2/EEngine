import test from 'node:test';
import assert from 'node:assert/strict';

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
