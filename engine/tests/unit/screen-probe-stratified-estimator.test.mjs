import test from "node:test";
import assert from "node:assert/strict";
import {probeOctSolidAngles} from "../../.test-dist/shaders/gi/screen_probe_gi.js";

test("8 interleaved angular strata retain every oct hemisphere cell in 8 opportunities",()=>{
  const bin=(s,phase)=>((s&3)*2+(phase&1))+8*((s>>2)*4+(phase>>1));
  for(let h=0;h<8;h++){
    const bins=new Set();for(let frame=0;frame<8;frame++)for(let s=0;s<8;s++)bins.add(bin(s,((frame&3)*2+(frame>>2)+h)&7));
    assert.equal(bins.size,64);
    const steady=new Set();for(let interval=0;interval<8;interval++)for(let s=0;s<8;s++)steady.add(bin(s,((2*2)+interval+h)&7));
    assert.equal(steady.size,64);
  }
  assert.ok(Math.abs(probeOctSolidAngles().reduce((a,b)=>a+b,0)-2*Math.PI)<1e-10);
});
test("full-oct-cell sampling with its solid-angle Jacobian integrates known physical moments",()=>{
  // Independent midpoint quadrature of the shader's analytic continuous mapping.
  const n=256;let area=0,cos=0,xMoment=0;
  for(let y=0;y<n;y++)for(let x=0;x<n;x++){
    const u=2*(x+.5)/n-1,v=2*(y+.5)/n-1,a=(u+v)*.5,b=(u-v)*.5,c=Math.max(0,1-Math.abs(a)-Math.abs(b)),len=Math.hypot(a,b,c);
    const measure=.5/(len*len*len)*4/(n*n);area+=measure;cos+=measure*c/len;xMoment+=measure*a/len;
  }
  assert.ok(Math.abs(area-2*Math.PI)<.001);assert.ok(Math.abs(cos-Math.PI)<.001);assert.ok(Math.abs(xMoment)<1e-8);
});
