import assert from "node:assert/strict";
import test from "node:test";
import {giForwardShadeWgsl} from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import {giSecondaryEventPartitionWgsl} from "../../.test-dist/shaders/gi/gi_secondary_events.js";
import {GI_CURRENT_LIGHTING_RESPONSE_WGSL} from "../../.test-dist/shaders/gi/gi_current_lighting_response.js";
import {giCurrentLightingFieldWgsl} from "../../.test-dist/shaders/gi/gi_current_lighting_field.js";

// Independent scalar reconstruction on n=(0,0,1). Cosine weights are
// exactly uniform over projected-disk area, not over spherical angle.
function reconstruct(moment, d) {
  const ax=4*moment[0],ay=4*moment[1],az=18*(moment[2]-2/3);
  const norm=Math.max(1,Math.hypot(ax,ay)+Math.max(2*az/3,-az/3));
  return Math.max(0,1+(ax*d[0]+ay*d[1]+az*(d[2]-2/3))/norm);
}
test("first moment reconstruction keeps cosine-normalized radiance energy, nonnegative support and white furnace",()=>{
  for(const m of [[0,0,2/3],[.32,.21,.53],[-.21,.42,.71],[0,0,.99],[.8,0,.1]]){
    let sum=0;
    for(let i=0;i<4096;i++){
      const r=Math.sqrt((i+.5)/4096),phi=i*2.399963229728653;
      const d=[r*Math.cos(phi),r*Math.sin(phi),Math.sqrt(1-r*r)],v=reconstruct(m,d);
      assert.ok(v>=0&&Number.isFinite(v));sum+=v;
      if(m[0]===0&&m[1]===0&&m[2]===2/3)assert.equal(v,1);
    }
    assert.ok(Math.abs(sum/4096-1)<.0015,JSON.stringify(m));
  }
  const src=GI_CURRENT_LIGHTING_RESPONSE_WGSL;
  assert.match(src,/field\.localIrradiance\+field\.indirectIrradiance/);
  assert.match(src,/prepare_direct_physical_sphere\(field\.sunDirection/);
  assert.match(src,/m\.roughness\*m\.roughness<0\.25/);
});
test("actual terminal product completes broad field paths before NEE and continuation without masquerading as reference",()=>{
  const field=giForwardShadeWgsl(true,false,true,"generic-secondary",true,true,false,"ordinary",true,true,false,true,true);
  assert.match(field,/currentLightingField:array<u32>/);
  assert.match(field,/if inVacuum&&full\.energy\.w==1\.0/);
  assert.match(field,/if q\.valid\{[\s\S]*?return FgiIncident\(q\.rgb,true,true,fieldKind\);/);
  assert.match(field,/if incident\.estimated\{fgi_set_local\(index,vec4f\(pathLocal,2\.0\)\);\}/);
  assert.match(field,/if fgi_state\(index\)\.x==2u\{return;\}/);
  const strict=giForwardShadeWgsl(true,false,true,"generic-secondary",true,true,false,"ordinary",true,true,false,true,false);
  assert.doesNotMatch(strict,/gi_current_lighting_response/);
  const partition=giSecondaryEventPartitionWgsl(true,true,true,true,true,true,true);
  assert.match(partition,/\|\|terminalMaterial\|\|ordinary\)/);
  assert.match(partition,/state!=2u/);
  const noGas=giSecondaryEventPartitionWgsl(true,true,false,true,true,true,true);
  assert.match(noGas,/let gasTag=1\.0/);
  const lookup=giCurrentLightingFieldWgsl("surfaceField");
  assert.match(lookup,/gi_current_lighting_field_lease/);
  assert.match(lookup,/gi_clf_known_source_spatial\(p,n,identity,geometry,h\)/);
  assert.doesNotMatch(lookup,/gi_clf_donor\(/);
  assert.match(lookup,/identity\.y/);
});

test("mapped normals use the physical clipped cosine hemisphere, not a strict equal-normal gate",()=>{
 for(const theta of [0,.25,.55,1.0,1.25]){
  const u=[Math.sin(theta),0,Math.cos(theta)],v=[0,0,1];
  const c=Math.cos(theta),h=.5*(1+c),beta=.5*(Math.PI-theta);
  const expected=u.map((x,j)=>(4*beta*x+2*Math.sin(theta)*v[j])/(3*Math.PI*h));
  let weight=0,m=[0,0,0];const M=96,P=256;
  for(let i=0;i<M;i++)for(let j=0;j<P;j++){
   const z=(i+.5)/M,r=Math.sqrt(1-z*z),phi=2*Math.PI*(j+.5)/P,d=[r*Math.cos(phi),r*Math.sin(phi),z];
   const w=Math.max(0,d.reduce((s,x,k)=>s+x*u[k],0));weight+=w;for(let k=0;k<3;k++)m[k]+=w*d[k];
  }
  assert.ok(Math.abs(2*weight/(M*P)-h)<.001);
  for(let k=0;k<3;k++)assert.ok(Math.abs(m[k]/weight-expected[k])<.0015,[theta,k,m[k]/weight,expected[k]].join());
 }
 assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/gi_field_clipped_cosine_mean/);
 assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/field\.visibleIncident/);
});
test("current visible endpoint product is checked against actual screen winner, not camera RGB",()=>{
 const s=giForwardShadeWgsl(true,false,true,"generic-secondary",true,true,false,"ordinary",true,true,false,true,true,true);
 assert.match(s,/visibleOrdinals\[winner\.instance_slot\]!=identity\.y/);
 assert.match(s,/deferred_is_valid_pixel\(r\.y,expectedFrame\)/);
 assert.match(s,/gi_secondary_visible_lighting_frame\(p,geometric,mapped,identity,sun,includeLocal,includeSun,visibleProjection\.frame\.x\)/);
 assert.match(s,/dot\(ng,geometric\)<0\.98\|\|dot\(n,mapped\)<0\.99/);
 assert.match(s,/let field|gi_secondary_visible_lighting/);
 assert.match(s,/if !field\.valid\{field=gi_current_lighting_field/);
 assert.doesNotMatch(s,/prev_lit_hdr/);
});

 test("projected actual solar disk irradiance is consumed once; point transfer is only normal ratio",()=>{
   const theta=.00465,cosR=Math.cos(theta),Le=[4,8,3],rho=[.5,.25,.75];
   const normal=[.6,0,.8],mu=normal[2];
   const N=16384;let integral=0;
   for(let i=0;i<N;i++){
     const c=1-(1-cosR)*(i+.5)/N,r=Math.sqrt(1-c*c),phi=i*2.399963229728653;
     const d=[r*Math.cos(phi),r*Math.sin(phi),c];
     integral+=Math.max(0,d.reduce((x,v,k)=>x+v*normal[k],0))/N;
   }
   const projected=Le.map(x=>x*integral);
   const truth=Le.map((x,k)=>rho[k]*x*(1+cosR)*.5*mu/Math.PI);
   // Same actual normal has ratio 1, not a second factor mu.
   for(let k=0;k<3;k++)assert.ok(Math.abs(rho[k]*projected[k]/Math.PI-truth[k])<2e-6);
   assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/field.sunProjected&&field.sunSourceActive/);
   assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/field.sunIrradiance\*\(q.no_l\/sourceCos\)/);
   assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/sourceCos<=sinR\|\|geomCos<=sinR\|\|shadeCos<=sinR/);
   const reader=giCurrentLightingFieldWgsl("field");
   assert.match(reader,/GI_CLF_PROJECTED_SOLAR=4096u/);
   assert.match(reader,/out.sunTanRadius=unpack2x16float\(field\[h\+15u\]\).y/);
   assert.match(reader,/GI_CLF_RASTER_SOLAR\|GI_CLF_PROJECTED_SOLAR/);
 });
 test("incident and outgoing are separate physical supports; moderate GGX is not anonymous diffuse Lo",async()=>{
   const {GI_SURFACE_CACHE_LOOKUP_WGSL}=await import("../../.test-dist/shaders/gi/gi_surface_cache.js");
   const f=giCurrentLightingFieldWgsl("field");
   assert.match(f,/GI_CLF_OUTGOING_SUPPORT=8192u/);
   assert.match(f,/gi_clf_known_source_spatial\(p,n,identity,geometry,h\)/);
   assert.match(f,/GI_CLF_OUTGOING_SUPPORT\)==0u\{return gi_clf_empty_pick/);
   assert.match(f,/GI_CLF_OUTGOING_VALID\|GI_CLF_OUTGOING_SUPPORT/);
   assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/m.roughness\*m.roughness<0.25/);
   assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL,/fn gi_clf_outgoing_material\(/);
   assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL,/select\(0\.7,0\.5,dielectricDiffuse\)/);
 });

 test("world field rows apply directional and hemisphere micro-aperture once without double-occluding raster donors",()=>{
   const microMean=(v)=>{
     if(v===1)return 1;
     const a=Math.sqrt(Math.max(1.0000001-v,1e-7)),t=Math.min(1,Math.max(0,a-0.1));
     return (1-t*t)+(2/a)*(t*t*t/3+0.05*t*t);
   };
   const microDir=(mu,v)=>v===1?1:Math.min(1,Math.max(0,(Math.min(1,Math.max(0,mu))+0.1)/Math.sqrt(Math.max(1.0000001-v,1e-7))));
   for(const mu of [0,0.25,0.6,1.0]){
     assert.equal(microMean(1),1);
     assert.equal(microDir(mu,1),1);
     let prevMean=0,prevDir=0;
     for(const occ of [0.1,0.35,0.65,0.9,1.0]){
       const m=microMean(occ),d=microDir(mu,occ);
       assert.ok(m>=prevMean-1e-12&&m<=1+1e-12);
       assert.ok(d>=prevDir-1e-12&&d<=1+1e-12);
       prevMean=m;prevDir=d;
     }
   }
   assert.doesNotMatch(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/m\.occlusion!=1\.0&&!field\.visibleIncident/);
   assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/worldLocalDiffuseMicro=mix\(gi_field_micro_mean\(m\.occlusion\),localDirMicro,localLen\)/);
   assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/min\(field\.sunVisibility,sunMicro\)/);
 });
