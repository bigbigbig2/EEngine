import test from "node:test";
import assert from "node:assert/strict";
import {
  megaLightsPackRadianceCpu as pack, megaLightsUnpackRadianceCpu as unpack,
  megaLightsRadianceBufferBytes, megaLightsDiscreteTicketsCpu,
  megaLightsV2DetDirectWgsl,megaLightsV2ShadeLitStochWgsl,megaLightsV2TemporalAccumWgsl,megaLightsV2ReblurLiteWgsl
} from "../../.test-dist/shaders/lighting/megalights_v2.js";
const f=Math.fround;
function referenceWord(input){
  const rgb=input.map(v=>Math.max(0,f(v)));
  const peak=Math.max(...rgb);if(peak<=f(1e-7))return 0;
  let e=0;
  while(e<31&&peak>=2**(e-15))e++;
  if(Math.floor(peak/2**(e-24)+0.5)===512)e=Math.min(e+1,31);
  const m=rgb.map(v=>Math.min(511,Math.floor(v/2**(e-24)+0.5)));
  return (m[0]|m[1]<<9|m[2]<<18|e<<27)>>>0;
}
test("ordinary Mega radiance scale zero and original 9-bit bytes unchanged",()=>{
  for(const rgb of [[0,0,0],[0.1,0.2,0.3],[0.001,0.002,1],[1,2,3],[128,256,512],[32768,16384,8192],[4.25,0.002,1.75]]){
    const [word,scale]=pack(rgb);assert.equal(scale,0);
    assert.equal(word,referenceWord(rgb),JSON.stringify(rgb));
  }
});
test("true rare compensation beyond both old 32768 and FP16 ranges retains original mantissa bound",()=>{
  const weights=[1,1e-30],tickets=megaLightsDiscreteTicketsCpu(weights),total=tickets.reduce((a,b)=>a+b);
  assert.ok(total/tickets[1]>65504);
  const source=[0.5,0.25,0.125],sample=source.map(x=>f(x*f(total/tickets[1])));
  const [word,scale]=pack(sample);assert.notEqual(scale,0);assert.ok(word<0xfffffffe);
  const decoded=unpack(word,scale);
  assert.ok(decoded[0]>65504);
  const expected=decoded.map(v=>v*tickets[1]/total);
  for(let i=0;i<3;i++)assert.ok(Math.abs(expected[i]-source[i])<=source[0]/256,String(expected));
  for(let e=-120;e<=127;e++){
    const rgb=[f(1.25*2**e),f(0.5*2**e),f(0.75*2**e)];
    if(!rgb.every(Number.isFinite))continue;
    const [w,k]=pack(rgb),got=unpack(w,k);
    assert.ok(w<0xfffffffe,"sentinel collision "+e);
    assert.ok(got.every(Number.isFinite),"decoded nonfinite "+e);
    assert.ok(got[0]>0,"positive lost "+e);
    const absoluteBound=Math.max(rgb[0]/256,2**-24);
    for(let i=0;i<3;i++)assert.ok(Math.abs(got[i]-rgb[i])<=absoluteBound,"e"+e+" channel "+i);
  }
  assert.deepEqual(pack([Infinity,1,1]),[0xfffffffe,0]);
  assert.deepEqual(unpack(0xfffffffe,0),[0,0,0]);
});
test("packed tail covers odd extents and concurrent independent half-word writes",()=>{
  for(const n of [1,2,3,127,128,129,640*360]){
    const bytes=megaLightsRadianceBufferBytes(n);
    assert.equal(bytes,Math.max(12,n*8+Math.ceil(n/2)*4));
    for(const pi of [0,n-1]){
      assert.ok(2*pi+1<2*n);
      assert.ok((2*n+(pi>>>1))*4+4<=bytes);
    }
  }
  const seqs=[[0,1,2,3],[0,2,1,3],[0,2,3,1],[2,3,0,1],[2,0,3,1],[2,0,1,3]];
  for(const [a,b] of [[0x127f,0x8001],[0,0x7f7f],[0x0102,0],[0,0]])for(const seq of seqs){
    let word=0xffffffff;
    for(const op of seq){
      if(op===0)word&=0xffff0000;
      if(op===1)word|=a;
      if(op===2)word&=0x0000ffff;
      if(op===3)word|=b<<16;
    }
    assert.equal(word>>>0,(a|b<<16)>>>0);
  }
});
test("production direct consumers share material aperture, exact scaled sample and history visibility",()=>{
  for(const rect of [false,true]){
    const det=megaLightsV2DetDirectWgsl(true,rect);
    assert.match(det,/native_micro_aperture/);assert.match(det,/ml_material_occ=rt0\.a/);
    assert.match(det,/ml_geometric_vis=vec3f\(sh_val\)/);
    assert.match(det,/ml_write_det\(out_idx,dims\.x\*dims\.y,ml_pack_radiance/);
  }
  for(const compact of [false,true])for(const wave of [false,true]){
    const shade=megaLightsV2ShadeLitStochWgsl(compact,true,true,wave);
    assert.match(shade,/ml_geometric_vis=deferred_unpack_rgb9e5\(req\.x\)/);
    assert.match(shade,/let st_inv_pdf = bitcast<f32>\(req\.w\)/);
    assert.match(shade,/req\.y&0xffff0000u\)\|ml_scale_pair/);
    assert.doesNotMatch(shade,/clamp\(ld \* st_scale.*ML_MAX_PACK_RAD/);
  }
  for(const inplace of [false,true]){
    const temporal=megaLightsV2TemporalAccumWgsl(inplace);
    assert.match(temporal,/ml_unpack_radiance\(req\.z,req\.y\)/);
    assert.match(temporal,/ml_hist_write\(px_idx,dims\.x\*dims\.y,d_pk,s_pk\)/);
    assert.doesNotMatch(temporal,/deferred_pack_rgb9e5\(min\(od|vis_rgb/);
  }
  const reblur=megaLightsV2ReblurLiteWgsl(true);
  assert.match(reblur,/ml_unpack_radiance\(det_pk\.x,scale\)/);
  assert.match(reblur,/select\(0\.0,-1\.0,visibility_pending\)/);
});
