import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {FrameGraph,FrameGraphContext} from "../../.test-dist/framegraph/FrameGraph.js";
import {nativeSceneDirectGraphBinding} from "../../.test-dist/render/program/NativeSceneDirectGraph.js";
import "../webgpu-test-globals.mjs";
import {megaLightsPrimaryDirectTailBytes,megaLightsV2DetDirectWgsl} from "../../.test-dist/shaders/lighting/megalights_v2.js";
import {armCaptureOverrides,clearCaptureOverrides,captureSceneFieldCandidate} from "../../.test-dist/devtools/CaptureOverrides.js";
import {nativeDirectSourcePixel,nativeDirectSourcePacketBytes} from "../../.test-dist/shaders/lighting/native_direct_source.js";
import {OpaqueDeferredLightingPass} from "../../.test-dist/render/lighting/OpaqueDeferredLightingPass.js";
import {opaqueDeferredPrimaryDirectFeedbackWgsl} from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import {GI_SURFACE_CACHE_PRIMARY_DIRECT_FEEDBACK_WGSL} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {giCurrentLightingFieldWgsl} from "../../.test-dist/shaders/gi/gi_current_lighting_field.js";
import {GI_CURRENT_LIGHTING_RESPONSE_WGSL} from "../../.test-dist/shaders/gi/gi_current_lighting_response.js";
import {giForwardShadeWgsl} from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import {giF90ApplyWgsl} from "../../.test-dist/shaders/gi/gi_source_exact_fallback.js";

test("actual 4x4 phase is exactly the current Mega stochastic donor and visits every NPOT pixel once",()=>{
 for(const compact of [false,true])for(const [w,h] of [[1,1],[65,37],[1920,1080],[1919,1079]]){
  const total=Math.ceil(w/4)*Math.ceil(h/4),hits=new Uint8Array(w*h);
  assert.equal(megaLightsPrimaryDirectTailBytes(w,h),total*16);
  assert.equal(nativeDirectSourcePacketBytes(w,h),total*16);
  for(let phase=0;phase<16;phase++)for(let y=0;y<Math.ceil(h/4);y++)for(let x=0;x<Math.ceil(w/4);x++){
   const [px,py]=nativeDirectSourcePixel(x,y,phase,compact);
   const qx=px>>>1,qy=compact?py>>>1:py;
   assert.equal(px&1,(phase^qy)&1);
   if(compact)assert.equal(py&1,((phase>>>1)^qx)&1);
   if(px<w&&py<h){assert.ok(y*Math.ceil(w/4)+x<total);hits[py*w+px]++;}
  }
  assert.ok(hits.every(n=>n===1));
 }
 const det=megaLightsV2DetDirectWgsl(true,true,true);
 assert.match(det,/native_direct_source_pixel\(tile,ml_params.flags_frame.x,compact\)/);
 assert.match(det,/4u\*native_direct_source_tile_index/);
 assert.doesNotMatch(det,/\+pi\*2u;\s*if ML_VISIBLE_ENABLED/);
});

test("uniform reservoir of actual positive sources and one external stochastic PDF retain spectral energy",()=>{
 const E=[[1,.5,.25],[2,4,1],[.1,.2,.3]],T=[[.8,.7,.6],[.4,.3,.2],[.9,.8,.7]];
 const truth=[0,1,2].map(c=>E.reduce((a,e,i)=>a+e[c]*T[i][c],0));
 const estimates=E.map((e,i)=>e.map((v,c)=>v*E.length*T[i][c]));
 for(let c=0;c<3;c++)assert.ok(Math.abs(estimates.reduce((a,e)=>a+e[c],0)/E.length-truth[c])<1e-12);
 const det=megaLightsV2DetDirectWgsl(true,true,true);
 assert.match(det,/let reject=\(0u-n\)%n/);
 assert.match(det,/scale\*f32\(ml_visible_count\)/);
 assert.match(det,/bitcast<u32>\(ml_visible_selected_distance\)\|0x80000000u/);
 assert.doesNotMatch(det,/fog_light_source_transmittance/); // hot primary shading has no Air/Gas math
});


test("actual new source producer has no old full screen incident copy and keeps candidate/reference tags distinct",()=>{
 try{
  clearCaptureOverrides();assert.equal(captureSceneFieldCandidate(),true);
  armCaptureOverrides(["candidate.transport-brick-field"]);assert.equal(captureSceneFieldCandidate(),true);
  armCaptureOverrides(["revert.transport-lumen-field"]);assert.equal(captureSceneFieldCandidate(),false);
 }finally{clearCaptureOverrides();}
 const shader=opaqueDeferredPrimaryDirectFeedbackWgsl(true,true,true,true);
 assert.match(shader,/native_direct_source_pixel\(id,primary_control.flags.x/);
 assert.match(shader,/fog_light_source_transmittance\(p,direction,distance,primary_fog/);
 assert.match(shader,/fog_light_solar_transmittance\(s.p/);
 assert.doesNotMatch(shader,/primary_compatible|for\(var oy=-1/);
 assert.doesNotMatch(shader,/incident_out|solar_out|gi_diff|gi_meta/);
 assert.match(shader,/atomicMax\(&field_winners/);
 assert.match(shader,/gi_surface_cache_primary_direct_apply/);
 const apply=giF90ApplyWgsl(false);
 assert.match(apply,/value.w==3.0&&\(cfg.w&16u\)!=0u&&!observationOnly/);
 assert.match(apply,/value.w!=2.0&&!estimated/);
});


test("actual FrameGraph access executor: early optical or GI-only final uniquely owns Native primary field source",()=>{
 for(const separate of [false,true])for(const sourceReady of [false,true]){
  const graph=new FrameGraph("Native sparse scene direct ownership");
  const vis={key:true},inst={current:true},ordinals={physical:true},fog={actualExtinction:true};
  const key=graph.import_resource("Geometry ABI5 VisibilityKey",{kind:"imported"},{gpu_texture:vis});
  const instances=graph.import_resource("current source instances",{kind:"imported"},inst);
  let token=graph.import_resource("actual direct source command product",{kind:"imported"},{});
  const medium=graph.import_resource("current authored source gas",{kind:"imported"},fog);
  const binding=nativeSceneDirectGraphBinding(key,instances,medium);
  const shared={field:{},cache:{},winners:{}};
  const source=sourceReady?{ordinals}:null;
  const calls=[];
  const consume=(stage,ownsSource,resources)=>{
   calls.push(stage);
   const value=binding.resolve(resources,ownsSource,shared,source);
   if(ownsSource&&sourceReady){
    assert.equal(value.visibilityKey,vis);assert.equal(value.instances,inst);assert.equal(value.ordinals,ordinals);assert.equal(value.fogParameters,fog);
   }else assert.equal(value,undefined);
  };
  if(separate){
   const early=graph.add("actual early field source",{},(_,r)=>consume("early",true,r));
   binding.declare(early,true);early.read(token);token=early.write(token);
  }
  const final=graph.add("actual final deferred resolve",{},(_,r)=>consume("final",!separate,r));
  binding.declare(final,!separate);final.read(token);final.make_side_effect();
  graph.compile().execute(new FrameGraphContext(),undefined);
  assert.deepEqual(calls,separate?["early","final"]:["final"]);
 }
 const bad=new FrameGraph("negative missing source dependency");
 const v=bad.import_resource("Geometry ABI5 VisibilityKey",{kind:"imported"},{});
 const i=bad.import_resource("instances",{kind:"imported"},{});
 const binding=nativeSceneDirectGraphBinding(v,i);
 bad.add("unregistered source",{},(_,r)=>binding.resolve(r,true,{field:{},cache:{},winners:{}},{ordinals:{}})).make_side_effect();
 assert.throws(()=>bad.compile().execute(new FrameGraphContext(),undefined),/undeclared resource/);
 const lower=readFileSync(new URL("../../src/render/program/FrameProgramLowering.ts",import.meta.url),"utf8");
 assert.match(lower,/declareDeferredLightingReads\(incidentNode,true\)/);
 assert.match(lower,/deferredResolveInput\(data.bindings,resources,command,undefined,true\)/);
 assert.match(lower,/declareDeferredLightingReads\(resolveNode,!separateSceneDirect\)/);
 assert.match(lower,/deferredResolveInput\(frame,resources,command,reflectionResolved,!separateSceneDirect\)/);
 assert.match(lower,/nativeDirectGraph.resolve\(resources,ownsSource,shared,source\)/);
 assert.match(lower,/if\(visibleIncidentToken!==undefined\)reflectionPass.read\(visibleIncidentToken\)/);
 assert.match(lower,/glassOpticalClosureId>=0\?\[glassOpticalClosureId\]/);
 assert.match(lower,/groundCoverDepth!==undefined\?\[result.frame.depth\]:\[\]/);
});


test("actual Native primary direct encoder records complete medium-bound claim and apply on the current field command",()=>{
 const proto=OpaqueDeferredLightingPass.prototype,owner=Object.create(proto);
 const geom={id:"actual-world-field"},fog={id:"actual-height-fog"},winners={id:"single-shared-winner"};
 const texture=id=>({id,createView(){return {id:id+"-view"};}});
 const event=[],claim={id:"claim"},apply={id:"apply"},layouts=[{},{}];
 const c={id:31,closed:false,allocateStagingSlice(data){assert.equal(data.byteLength,16);return {buffer:{id:"staging"},offset:0};},copyBufferToBuffer(...args){event.push(["params",args.at(-1)]);},clearBuffer(buffer){event.push(["clear",buffer]);},onAborted:{addOne(){}}};
 const encoder={beginComputePass({label}){event.push(["begin",label]);return {setPipeline(p){event.push(["pipeline",p.id]);},setBindGroup(i,g){event.push(["bind",i,g]);},dispatchWorkgroups(x,y){event.push(["dispatch",x,y]);},end(){event.push(["end"]);}};}};
 c.gpu_encoder=encoder;
 owner.getPrimaryDirectPipeline=(mega,physical,shadow,cloud)=>{assert.deepEqual([mega,physical,shadow,cloud],[true,true,true,false]);return {claim,apply,layouts};};
 owner.primaryDirectParams={id:"parameters"};owner.bindGroups={create(_,d){return d;}};
 const frame={command:c,scenePrimaryDirect:{field:{commandId:31,geometry:geom},cache:{geometry:geom,life:{},material:{},worldUniform:{}},winners,visibilityKey:texture("winner"),instances:{},ordinals:{},fogParameters:fog},settings:{},width:65,height:37,depth:texture("depth"),sunShadowMask:texture("sun"),deferredGbuf:{rt2View:{},rt0View:{}},profile:{sunShadows:true},lightingEntries:[{binding:4,resource:{buffer:{}}},{binding:12,resource:{buffer:{id:"physical"}}},{binding:14,resource:{id:"actual-air-LUT"}},{binding:20,resource:{id:"actual-air-sampler"}}]};
 const mega={det:{id:"actual-det"},ray:{id:"actual-selected-source"},compact:true,detWork:false,allStochastic:true,frame:42};
 assert.equal(owner.encodePrimaryDirectFeedback(encoder,frame,mega,true,true,false,false),true);
 assert.equal(owner.lastPrimaryDirectEncodedCommand,31);
 assert.deepEqual(event.filter(x=>x[0]==="pipeline"),[["pipeline","claim"],["pipeline","apply"]]);
 assert.deepEqual(event.filter(x=>x[0]==="dispatch"),[["dispatch",3,2],["dispatch",3,2]]);
 assert.ok(event.find(x=>x[0]==="clear")[1]===winners);
 const g=event.find(x=>x[0]==="bind"&&x[1]===0)[2].entries;
 assert.equal(g.find(x=>x.binding===15).resource.buffer,fog);
 assert.equal(g.find(x=>x.binding===16).resource.id,"actual-air-LUT");
 assert.equal(g.find(x=>x.binding===17).resource.id,"actual-air-sampler");
 assert.equal(g.find(x=>x.binding===11).resource.buffer,mega.ray);
 frame.scenePrimaryDirect.field.commandId=30;event.length=0;
 assert.equal(owner.encodePrimaryDirectFeedback(encoder,frame,mega,true,true,false,false),false);
 assert.equal(event.length,0);
});


test("actual source-field commit and distinct ordinary terminal use the same medium-qualified radiance units",()=>{
 const writer=GI_SURFACE_CACHE_PRIMARY_DIRECT_FEEDBACK_WGSL;
 const reader=giCurrentLightingFieldWgsl("field");
 const consumer=giForwardShadeWgsl(true,false,true,"generic-secondary",true,true,false,"ordinary",true,true,false,true,true,false);
 assert.match(writer,/gi_clf_probe_source_slot\(p,n,identity,geometry,lease\)/);
 assert.match(writer,/\(flags&~\(2048u\|4096u\)\)\|64u\|128u\|1024u\|select\(2048u,flags&4096u,retainWorldSolar\)/);
 assert.match(writer,/actualSolar\*select\(max\(dot\(gm.normal,sunDirection\),0.0\),1.0,worldProjected\)/);
 assert.match(writer,/albedo.directBounce\*\(newLocal\+projected\)\/GI_SURFACE_CACHE_PI/);
 assert.match(reader,/out.visibleIncident=\(flags&GI_CLF_RASTER_SOLAR\)!=0u/);
 assert.match(reader,/GI_CLF_INDIRECT_MEDIUM\|GI_CLF_DIRECT_MEDIUM/);
 assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/!field.indirectMediumQualified/);
 assert.match(GI_CURRENT_LIGHTING_RESPONSE_WGSL,/field.localIrradiance\+field.indirectIrradiance\*gi_field_micro_mean/);
 assert.match(consumer,/return FgiIncident\(q.rgb,true,true,fieldKind\)/);
 assert.match(consumer,/if incident.estimated\{fgi_set_local/);
 // Independent simple physical witness: a current source with constant
 // cosine-proposed incident C gives E=pi*C and Lo=rho*C. The source gas
 // attenuation belongs to the actual local incident sample once, never
 // to camera exposure or a second direct/indirect attenuation.
 const C=[.5,.25,.125],rho=[.8,.5,.25],local=[2,1,.5],sigma=[.1,.2,.3],distance=4;
 const E=local.map((x,c)=>x*Math.exp(-sigma[c]*distance));
 const Lo=C.map((x,c)=>(E[c]+Math.PI*x)*rho[c]/Math.PI);
 for(let c=0;c<3;c++)assert.ok(Math.abs(Lo[c]-(rho[c]*C[c]+rho[c]*E[c]/Math.PI))<1e-12);
});
