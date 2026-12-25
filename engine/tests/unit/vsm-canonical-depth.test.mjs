import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
const read=p=>fs.readFileSync(new URL("../../src/"+p,import.meta.url),"utf8");
test("R2.08 original triangle plane is invariant at actual relocated canonical taps, SW and hardware integer center",()=>{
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
test("R2.08 actual source shared canonical evaluation in SW and all hardware variants, no raster-depth fallback",()=>{
  const geo=read("shaders/vsm/vsm_geometry.ts"),hw=read("shaders/vsm/vsm_prepared_raster.ts"),host=read("render/vsm/VsmGeometryRaster.ts");
  assert.match(geo,/fn vsm_canonical_depth_at[\s\S]*?fma\(slope.y, d.y, fma\(slope.x, d.x, anchor.z\)\)/);
  const sw=geo.slice(geo.indexOf("fn vsm_sw_raster_triangle("),geo.indexOf("@compute @workgroup_size(1)",geo.indexOf("fn vsm_sw_raster_triangle(")));
  assert.match(sw,/let depth_plane = vsm_canonical_depth_plane\(vec3f\(local0, z0\)/);
  assert.ok(sw.indexOf("let depth_plane")<sw.indexOf("if (det_fb >= 0.0)"),"plane uses original triangle before coverage winding swap");
  assert.match(sw,/vsm_canonical_depth_at\(depth_plane.anchor, depth_plane.slope/);
  assert.match(sw,/vsm_sw_omm_eval_n3/);
  assert.match(sw,/atomicMax\(&sw_depth/);
  assert.doesNotMatch(sw,/row_z|z \+= dz_dx/);
  assert.match(hw,/@interpolate\(flat, first\) depth_anchor/);
  assert.match(hw,/if vertex % 3u == 0u/);
  assert.match(hw,/vsm_canonical_depth_plane\(vsm_depth_local\(a, page\), vsm_depth_local\(b, page\), vsm_depth_local\(c, page\)\)/);
  assert.equal((hw.match(/-> @builtin\(frag_depth\) f32/g)||[]).length,3);
  assert.equal((hw.match(/return vsm_fragment_depth\(fragment.position/g)||[]).length,3);
  assert.match(hw,/vec2i\(position.xy\) - vec2i\(slope_origin.zw\)/);
  assert.doesNotMatch(hw,/return position.z|return fragment.position.z/);
  assert.match(host,/fragment: \{ module: \{ code: shader.source \}, entryPoint: shader.fragmentEntryPoint, targets: \[\] \}/);
});
