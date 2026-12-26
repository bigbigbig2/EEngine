/** One actual source publication + one independent small GPU diagnostic of
 * production world-medium event functions. No forced winners, no frame
 * accumulation, no replacement of source buffers in the renderer. */
import assert from "node:assert/strict";
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {FogView} from "../../.test-dist/render/environment/FogView.js";
import {ATMOSPHERE_RUNTIME_WGSL} from "../../.test-dist/shaders/atmosphere/runtime.js";
import {FOG_TYPES_AND_SAMPLING_WGSL} from "../../.test-dist/shaders/atmosphere/height_fog.js";
import {FOG_LOCAL_VOLUME_WGSL} from "../../.test-dist/shaders/atmosphere/volumetric_fog.js";
import {GLOBAL_WIND_TYPES_WGSL} from "../../.test-dist/shaders/atmosphere/wind.js";
import {FOG_WORLD_DENSITY_WGSL} from "../../.test-dist/shaders/atmosphere/fog_world_density.js";
import {FOG_SPARSE_WORLD_EVENT_WGSL} from "../../.test-dist/shaders/atmosphere/fog_sparse_world_event.js";
import {SECONDARY_NEE_WORLD_FALLBACK_WGSL} from "../../.test-dist/shaders/gi/gi_secondary_medium_transmittance.js";
import {FOG_SPARSE_AIR_TRACKING_WGSL} from "../../.test-dist/shaders/atmosphere/fog_sparse_air_tracking.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";
const N=4096,MODES=4,ROWS=N*MODES+2,WORDS=16;
const code=`
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${FOG_LOCAL_VOLUME_WGSL}
${GLOBAL_WIND_TYPES_WGSL}
${FOG_WORLD_DENSITY_WGSL}
${FOG_SPARSE_WORLD_EVENT_WGSL}
${FOG_SPARSE_AIR_TRACKING_WGSL}
${SECONDARY_NEE_WORLD_FALLBACK_WGSL}
@group(0) @binding(0) var<uniform> actualFog:FogParameters;
@group(0) @binding(1) var<storage,read> volumes:array<FogLocalVolume>;
@group(0) @binding(2) var<uniform> wind:GlobalWindParameters;
@group(0) @binding(3) var gust:texture_2d<f32>;
@group(0) @binding(4) var gustSampler:sampler;
@group(0) @binding(5) var<uniform> actualAir:PhysicalEnvironmentParameters;
@group(0) @binding(6) var trans:texture_2d<f32>;
@group(0) @binding(7) var multi:texture_2d<f32>;
@group(0) @binding(8) var lutSampler:sampler;
@group(0) @binding(9) var<storage,read_write> out:array<vec4f>;
fn fog_fixture_air()->PhysicalEnvironmentParameters{
 var env=actualAir;env.aerial_disabled=0u;env.diagnostic_mode=0u;
 // Controlled homogeneous Air optical density makes analytic T independent
 // of the sampling code. Actual source evaluator/LUTs remain current.
 env.rayleigh_density_exp_scale=0.0;env.mie_density_exp_scale=0.0;env.absorption_extinction=vec3f(0);return env;
}
fn fixture_ref(env:PhysicalEnvironmentParameters,steps:u32)->vec3f{
 let distance=2000.0;let origin=vec3f(0,1,0);let d=vec3f(1,0,0);let sigma=sparse_air_sigma(origin,env)+vec3f(0.0005);
 var sum=vec3f(0);let ds=distance/f32(steps);
 for(var j=0u;j<steps;j++){
  let t=(f32(j)+0.5)*ds;let field=atmosphere_world_segment_field(origin+d*t,d,env,trans,multi,lutSampler);
  if !field.valid{return vec3f(-1);}sum+=field.source*exp(-sigma*t)*ds;
 }return sum;
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>${N*MODES+1}u{return;}let base=i*4u;
 if actualFog.control_and_counts.y!=0u||!all(actualFog.primary_extinction_falloff.rgb==vec3f(0.5))||!all(actualFog.primary_scattering_g.rgb==vec3f(.25,.125,0.0)){out[base]=vec4f(-1);return;}
 if i==${N*MODES+1}u{
  var capOne=actualFog;var capTenth=actualFog;
  capOne.inscatter_color_and_max_opacity.w=1.0;capTenth.inscatter_color_and_max_opacity.w=0.1;
  let p=vec3f(0,1,0);let d=vec3f(1,0,0);
  var seed1=0x2d3e17u;var seed2=seed1;
  let e1=fog_sparse_world_event_channel(p,d,2.0,false,capOne,&volumes,wind,gust,gustSampler,&seed1,3u);
  let e2=fog_sparse_world_event_channel(p,d,2.0,false,capTenth,&volumes,wind,gust,gustSampler,&seed2,3u);
  let n1=secondary_nee_world_fallback(p,d,2.0,false,capOne,&volumes,wind,gust,gustSampler,0x327f1u,0.0);
  let n2=secondary_nee_world_fallback(p,d,2.0,false,capTenth,&volumes,wind,gust,gustSampler,0x327f1u,0.0);
  let raw=FogOpticalResult(vec3f(.2,.3,.4),vec3f(exp(-1.0)));
  let c1=fog_apply_max_opacity(raw,capOne);let c2=fog_apply_max_opacity(raw,capTenth);
  out[base]=vec4f(f32(e1.kind),e1.t,e1.sigmaT,f32(e1.kind!=2u&&e1.kind==e2.kind&&e1.t==e2.t&&e1.sigmaT==e2.sigmaT&&all(e1.scattering==e2.scattering)&&seed1==seed2));
  out[base+1u]=n1;out[base+2u]=n2;
  out[base+3u]=vec4f(c1.transmittance.x,c2.transmittance.x,c2.inscattering.x,f32(all(c1.transmittance==raw.transmittance)));
  return;
 }
 if i==${N*MODES}u{
  let env=fog_fixture_air();let sigma=sparse_air_sigma(vec3f(0,1,0),env)+vec3f(.0005);let t=exp(-sigma*2000.0);
  let air0=fixture_ref(env,128u);let air1=fixture_ref(env,256u);
  let emission=vec3f(.1,.2,.3)*.0005*(vec3f(1)-t)/sigma;
  out[base]=vec4f(t,1);out[base+1u]=vec4f(air1,1);out[base+2u]=vec4f(emission,1);out[base+3u]=vec4f(air0,1);return;
 }
 let mode=i/${N}u;var f=actualFog;var seed=fog_sparse_hash(i^0x4b1971e3u);var d=vec3f(1,0,0);var origin=vec3f(0,1,0);var distance=2.0;var escape=false;
 if mode==1u{f.primary_scattering_g=vec4f(0,0,0,f.primary_scattering_g.w);}
 if mode==2u{
  origin=vec3f(0,0,0);d=vec3f(0,select(1.0,-1.0,(i&1u)!=0u),0);f.primary_extinction_falloff.w=0.5;f.height_range_and_flags.x=0.0;escape=true;distance=FOG_EVENT_INFINITY;
 }
 if mode==3u{f.primary_extinction_falloff=vec4f(vec3f(.0005),0);f.primary_scattering_g=vec4f(0,0,0,f.primary_scattering_g.w);distance=2000.0;}
 let event=fog_sparse_world_event(origin,d,distance,escape,f,&volumes,wind,gust,gustSampler,&seed);
 out[base]=vec4f(f32(event.kind),event.t,event.sigmaT,f32(event.attempts));
 if mode==3u{
  if event.kind==2u{return;}let flight=select(distance,event.t,event.kind==1u);var airSeed=seed^0x7f01a92bu;
  let air=sparse_air_flight(origin,d,flight,fog_fixture_air(),trans,multi,lutSampler,&airSeed);if !air.valid{return;}
  out[base+1u]=vec4f(select(air.transmittance,vec3f(0),event.kind==1u),1);
  out[base+2u]=vec4f(air.source,1);out[base+3u]=vec4f(select(vec3f(0),air.transmittance*vec3f(.1,.2,.3),event.kind==1u),1);return;
 }
 if event.kind==1u{
  var phaseSeed=seed^0x8274d31bu;let phase=fog_sparse_phase(event,d,f,&volumes,wind,gust,gustSampler,&phaseSeed);
  out[base+1u]=vec4f(phase.weight,f32(phase.valid));out[base+2u]=vec4f(dot(d,phase.direction),phase.pdf,0,1);
 }
}
`;
export async function runFogSparseWorldJointGpu(){
 const W=96,H=64,renderer=new Renderer({autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},imageTextureKernels:await evaluationImageKernels()});
 const old=FogView.prototype.encode;let target,output,read,seen=null;const errors=[];
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});renderer.resize(W,H);renderer.temporal_jitter_enabled=false;renderer.bloom_enabled=false;renderer.fsr3_enabled=false;
  const dev=renderer.device;dev.addEventListener("uncapturederror",e=>errors.push(e.error.message));const scene=new Scene();scene.physical_environment.setSolarEnabled(true);scene.physical_environment.setSun([0,1,0],[1,1,1]);
  scene.volumetrics.configureHeight({enabled:true,froxelEnabled:true,froxelQuality:"performance",scattering:[.25,.125,0],extinction:[.5,.5,.5],heightFalloff:0,baseHeight:0,startDistance:0,froxelMaxDistance:20,maxOpacity:1,skyContribution:0,solarLighting:true,localLighting:false,shadows:false,g:.58,noiseStrength:0,temporalBlend:0});
  const m=new StandardMaterial(),box=Mesh.from(new BoxGeometry(2,2,2),m);box.position.set(0,0,-4);scene.add(box);
  const camera=new PerspectiveCamera({aspect:W/H,fov:60,near:.1,far:30});camera.position.set(0,1,4);camera.lookAt({x:0,y:0,z:-4});camera.update();
  target=dev.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});const view=renderer.createView({scene,camera,target,temporal:false,fixedExposure:1});
  FogView.prototype.encode=function(command,frame,environment,...rest){const actual=old.call(this,command,frame,environment,...rest);if(actual&&frame.enabled)seen={frame,environment,actual};return actual;};
  await renderer.prepare(scene);const deadline=performance.now()+90000;while(!seen){renderer.render(view);await new Promise(r=>setTimeout(r,8));assert.ok(performance.now()<deadline,"actual current fog source publication unavailable");}
  await dev.queue.onSubmittedWorkDone();const {frame,environment}=seen;assert.ok(frame.volumesBuffer&&environment.wind.uniform&&environment.luts.views.multiScattering);
  const module=dev.createShaderModule({code,label:"Actual sparse joint world medium physical controls"});const info=await module.getCompilationInfo();assert.equal(info.messages.filter(x=>x.type==="error").length,0,info.messages.map(x=>x.message).join("\n"));
  const pipe=await dev.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"main"}});output=dev.createBuffer({size:ROWS*WORDS*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});read=dev.createBuffer({size:output.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const b=(binding,buffer)=>({binding,resource:{buffer}}),tex=(binding,resource)=>({binding,resource});
  const group=dev.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[b(0,frame.parametersBuffer),b(1,frame.volumesBuffer),b(2,environment.wind.uniform),tex(3,environment.wind.gustView),tex(4,environment.wind.sampler),b(5,environment.parameters),tex(6,environment.luts.views.transmittance),tex(7,environment.luts.views.multiScattering),tex(8,environment.luts.sampler),b(9,output)]});
  const enc=dev.createCommandEncoder(),pass=enc.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(0,group);pass.dispatchWorkgroups(Math.ceil(ROWS/64));pass.end();enc.copyBufferToBuffer(output,0,read,0,output.size);dev.queue.submit([enc.finish()]);await read.mapAsync(GPUMapMode.READ);
  const a=new Float32Array(read.getMappedRange()),stats=[];
  for(let mode=0;mode<4;mode++){
   let events=0,escapes=0,upwardEscapes=0,downEvents=0,phaseSamples=0,phaseMean=0,weightError=0;const sums=[Array(3).fill(0),Array(3).fill(0),Array(3).fill(0)];
   for(let i=0;i<N;i++){
    const p=(mode*N+i)*WORDS,kind=a[p];assert.ok(kind===0||kind===1,`actual gas event pending mode=${mode} lane=${i} kind=${kind}`);
    events+=Number(kind===1);escapes+=Number(kind===0);if(mode===2){if((i&1)===0)upwardEscapes+=Number(kind===0);else downEvents+=Number(kind===1);}
    if(mode<3&&kind===1){assert.equal(a[p+7],1);const w=mode===1?[0,0,0]:[.5,.25,0];for(let k=0;k<3;k++)weightError=Math.max(weightError,Math.abs(a[p+4+k]-w[k]));if(mode!==1){phaseMean+=a[p+8];phaseSamples++;}}
    if(mode===3){for(let j=0;j<3;j++){assert.equal(a[p+7+j*4],1);for(let k=0;k<3;k++)sums[j][k]+=a[p+4+j*4+k];}}
   }
   if(mode<2)assert.ok(Math.abs(escapes/N-Math.exp(-1))<.035,`fixed finite actual event CDF mode ${mode}`);
   if(mode===2){assert.ok(Math.abs(upwardEscapes/(N/2)-Math.exp(-1))<.045);assert.equal(downEvents,N/2,"true non-thinning downward escape must collide");}
   if(mode<3){assert.ok(weightError<.00005);if(mode!==1)assert.ok(Math.abs(phaseMean/phaseSamples-.58)<.06,"actual HG mean direction");}
   stats.push({mode,events,escapes,upwardEscapes,downEvents,weightError,phaseMean:phaseSamples?phaseMean/phaseSamples:null,means:sums.map(v=>v.map(x=>x/N))});
  }
  const rp=N*MODES*WORDS,truth=[0,1,2].map(j=>Array.from(a.slice(rp+4*j,rp+4*j+3))),coarseAir=Array.from(a.slice(rp+12,rp+15));const measured=stats[3].means;
  assert.ok(truth[1].some(v=>v>0),"actual positive additive atmospheric source required");
  for(let k=0;k<3;k++){
   assert.ok(Math.abs(coarseAir[k]-truth[1][k])<=Math.max(1e-6,Math.abs(truth[1][k])*.002),"independent Air source integration convergence");
   assert.ok(Math.abs(measured[0][k]-truth[0][k])<.035,"joint gas+Air analytic transmission");
   assert.ok(Math.abs(measured[1][k]-truth[1][k])<=Math.max(.00002,Math.abs(truth[1][k])*.075),"joint conditional Air additive source");
   assert.ok(Math.abs(measured[2][k]-truth[2][k])<=.012,"joint actual gas emission source");
  }
  const cp=(N*MODES+1)*WORDS;
  const cap=Array.from(a.slice(cp,cp+WORDS));
  assert.equal(cap[3],1,"same actual world first event, channel and seed at camera cap .1/1");
  assert.equal(cap[7],1,"selected NEE fallback physically qualified");
  assert.deepEqual(cap.slice(4,8),cap.slice(8,12),"selected world NEE identical at camera cap .1/1");
  assert.ok(Math.abs(cap[12]-Math.exp(-1))<1e-6&&Math.abs(cap[13]-.9)<1e-6&&Math.abs(cap[14]-.2*.1/(1-Math.exp(-1)))<1e-6&&cap[15]===1,
    "actual camera presentation cap retains exactly the physical S/opacity ratio");
  read.unmap();assert.equal(errors.length,0,errors.join(";"));return {ok:true,scope:"one actual current fog publication, exact production grey first-event/phase and conditional RGB Air tracking; finite absorbing/scattering, true infinite upward/downward, independent homogeneous transfer plus actual Air source quadrature",actual:seen.actual,N,stats,truth,coarseAir,cap,gpuErrors:errors};
 }finally{FogView.prototype.encode=old;output?.destroy();read?.destroy();target?.destroy();renderer.destroy();}
}
