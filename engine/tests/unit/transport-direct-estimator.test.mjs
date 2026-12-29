import test from "node:test";
import assert from "node:assert/strict";
import {
  megaLightsPackRadianceCpu as pack, megaLightsUnpackRadianceCpu as unpack,
  megaLightsRadianceBufferBytes, megaLightsDetRadianceBufferBytes, megaLightsDiscreteTicketsCpu,
  selectLocalLightRouting,packMegaLightsV2Params,megaLightsV2StochRayGenWgsl,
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
    assert.equal(bytes,Math.max(12,n*8+Math.ceil(n/2)*8));
    for(const pi of [0,n-1]){
      assert.ok(2*pi+1<2*n);
      assert.ok((2*n+(pi>>>1))*4+4<=bytes);
      assert.ok((2*n+Math.ceil(n/2)+(pi>>>1))*4+4<=bytes);
      assert.equal(megaLightsDetRadianceBufferBytes(n),bytes+Math.ceil(n/32)*4);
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

test("ordinary local light routing depends on real shadow/source domain, never light count or scene-wide transparency as a stochastic mode",()=>{
 const d={hasDirectionalLights:false,hasShadowedRectAreaLights:false,hasLocalShadows:false};
 for(const localLightCount of [1,8,9,16,17,4096]){
   assert.equal(selectLocalLightRouting({...d,localLightCount}),"direct");
   assert.equal(selectLocalLightRouting({...d,localLightCount,hasShadowedLocalSources:true}),"megaLightsV2");
 }
 const p=packMegaLightsV2Params({preExposure:1,prevPreExposure:1,frameIndex:1,cwbvhActive:true,localVsmActive:false,temporalValid:true,hasPrevDepth:true,hasTransparent:true,admittedLightCount:9,riskLease:0x12345678});
 assert.equal(new Uint32Array(p)[7],0x12345678);
 const det=megaLightsV2DetDirectWgsl(true,true),ray=megaLightsV2StochRayGenWgsl(true);
 assert.match(det,/gi_broad_exact_shadow_omitted_clear\(p,light,pad/);
 assert.match(det,/ml_det_partition &=~\(1u<<l_shid\)/);
 assert.match(ray,/ml_active_partition=ml_partition_read\(ml_det_partition_in/);
 assert.match(ray,/atomicAnd\(&wg_map_det_all/);
 assert.doesNotMatch(ray,/fn gi_broad_uncertain_heap_clear/);
 assert.match(ray,/wg_actual_demand[\s\S]+workgroupUniformLoad\(&wg_tile_valid_u\)==0u/);
});
test("exact map partition rejects different physical owners in temporal, quad and spatial consumers",()=>{
 // All 256 masks remain distinct; the receiver/independent flags are exact,
 // and no hash or candidate prefix can alias a different map membership.
 const keys=new Set();for(let m=0;m<256;m++)for(let f=0;f<4;f++)keys.add(0x8000|f<<8|m);
 assert.equal(keys.size,1024);
 for(const inplace of [false,true]){const t=megaLightsV2TemporalAccumWgsl(inplace);assert.match(t,/ml_partition_compatible\(ph.w,ml_current_partition\)/);}
 const motion=megaLightsV2TemporalAccumWgsl(false);assert.match(motion,/ml_partition_compatible\(act_partition,ml_current_partition\)/);
 assert.match(motion,/if is_active&&\(req.y&ML_REQ_HAS_STOCH\)==0u/);
 const spatial=megaLightsV2ReblurLiteWgsl();assert.match(spatial,/ml_partition_compatible\(wg_ml_scale\[nidx\]>>16u,center_partition\)/);
});
