import test from "node:test";
import assert from "node:assert/strict";
const f=Math.fround, add=(x,y)=>f(x+y), sub=(x,y)=>f(x-y), mul=(x,y)=>f(x*y), fma=(a,b,c)=>f(a*b+c);
function plane(a,b,c){
  const ab=b.map((v,i)=>sub(v,a[i])),ac=c.map((v,i)=>sub(v,a[i]));
  const det=sub(mul(ab[0],ac[1]),mul(ab[1],ac[0]));
  if(!Number.isFinite(det)||det===0)return null;
  const sx=f(sub(mul(ab[2],ac[1]),mul(ac[2],ab[1]))/det),sy=f(sub(mul(ab[0],ac[2]),mul(ac[0],ab[2]))/det);
  return Number.isFinite(sx)&&Number.isFinite(sy)?{a,sx,sy}:null;
}
function depth(p,x,y){
  if(!p)return null;
  const v=fma(p.sy,sub(y,p.a[1]),fma(p.sx,sub(x,p.a[0]),p.a[2]));
  return v>0&&v<=1?v:null;
}
test("Original triangle plane is invariant at actual relocated canonical taps, SW and hardware integer center",()=>{
  const a=[-17.25,9.5,0.4875].map(f),b=[68.125,14.75,0.51].map(f),c=[11.5,83.25,0.53].map(f);
  const p=plane(a,b,c);
  for(const [tx,ty] of [[7,54],[5,58],[0,0],[63,63],[32,31]]){
    const sw=depth(p,tx+.5,ty+.5);
    for(const [sx,sy] of [[9,13],[58,44],[0,0],[63,63]]){
      const ox=sx*64,oy=sy*64,fx=f(ox+tx+.5),fy=f(oy+ty+.5);
      assert.equal(depth(p,Math.trunc(fx)-ox+.5,Math.trunc(fy)-oy+.5),sw);
    }
    const exact=(x,y)=>{const ab=b.map((z,i)=>z-a[i]),ac=c.map((z,i)=>z-a[i]),d=ab[0]*ac[1]-ab[1]*ac[0];return a[2]+(ab[2]*ac[1]-ac[2]*ab[1])/d*(x-a[0])+(ab[0]*ac[2]-ac[0]*ab[2])/d*(y-a[1]);};
    assert.ok(Math.abs(sw-exact(tx+.5,ty+.5))<1e-7);
  }
  assert.equal(plane([0,0,.5],[1,1,.6],[2,2,.7]),null);
  const near=plane([0,0,.5],[1,0,.5],[1,2**-20,.5]);assert.ok(near);assert.equal(depth(near,.5,.5),.5);
  assert.equal(depth(plane([0,0,1.1],[1,0,1.1],[0,1,1.1]),.5,.5),null);
});
