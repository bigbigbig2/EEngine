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
import {FOG_SPARSE_AIR_TRACKING_WGSL} from "../../.test-dist/shaders/atmosphere/fog_sparse_air_tracking.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";
const N=8192,MODES=4,ROWS=N*MODES+1,WORDS=16;
const code=`
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${FOG_LOCAL_VOLUME_WGSL}
${GLOBAL_WIND_TYPES_WGSL}
${FOG_WORLD_DENSITY_WGSL}
${FOG_SPARSE_WORLD_EVENT_WGSL}
${FOG_SPARSE_AIR_TRACKING_WGSL}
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
 env.rayleigh_density_exp_scale=0.0;env.mie_density_exp_scale=0.0;env.absorption_extinction=vec3f(0);return env;
}
fn hero_fixture_ref(env:PhysicalEnvironmentParameters,steps:u32)->vec3f{
 let distance=2000.0;let origin=vec3f(0,1,0);let d=vec3f(1,0,0);let sigma=sparse_air_sigma(origin,env)+vec3f(.0005,.00025,0);
 var sum=vec3f(0);let ds=distance/f32(steps);
 for(var j=0u;j<steps;j++){
  let t=(f32(j)+0.5)*ds;let field=atmosphere_world_segment_field(origin+d*t,d,env,trans,multi,lutSampler);
  if !field.valid{return vec3f(-1);}sum+=field.source*exp(-sigma*t)*ds;
 }return sum;
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>${N*MODES}u{return;}let base=i*4u;
 if actualFog.control_and_counts.y!=0u||!all(actualFog.primary_extinction_falloff.rgb==vec3f(.5,.25,0))||!all(actualFog.primary_scattering_g.rgb==vec3f(.25,.125,0)){out[base]=vec4f(-1);return;}
 let emission=fog_emissive_color(actualFog);
 if i==${N*MODES}u{
  let env=fog_fixture_air();let gas=vec3f(.0005,.00025,0);let sigma=sparse_air_sigma(vec3f(0,1,0),env)+gas;let t=exp(-sigma*2000.0);
  let air0=hero_fixture_ref(env,128u);let air1=hero_fixture_ref(env,256u);
  let gasSource=emission*gas*(vec3f(1)-t)/sigma;
  out[base]=vec4f(t,1);out[base+1u]=vec4f(air1,1);out[base+2u]=vec4f(gasSource,1);out[base+3u]=vec4f(air0,1);return;
 }
 let mode=i/${N}u;var f=actualFog;var seed=fog_sparse_hash(i^0xa29731bdu);let origin=vec3f(0,1,0);let d=vec3f(1,0,0);
 if mode==2u{
   // Historical gray process must reject actual chromatic source rather than
   // silently average it. A true gray copy preserves old full RGB weights.
   let rejected=fog_sparse_world_event(origin,d,2.0,false,f,&volumes,wind,gust,gustSampler,&seed);
   f.primary_extinction_falloff=vec4f(vec3f(.5),0);
   let q=fog_sparse_world_event(origin,d,2.0,false,f,&volumes,wind,gust,gustSampler,&seed);
   out[base]=vec4f(3,f32(q.kind),f32(rejected.kind),1);
   out[base+1u]=vec4f(vec3f(f32(q.kind==0u)),1);
   if q.kind==1u{let phase=fog_sparse_phase(q,d,f,&volumes,wind,gust,gustSampler,&seed);out[base+3u]=vec4f(phase.weight,f32(phase.valid));}return;
 }
 let chosen=fog_sparse_hero_step(0.0,true,&seed);if !chosen.valid{return;}
 let hero=chosen.channel;let initialScale=chosen.scale;var pathScale=initialScale;
 if mode==3u{
   f.primary_extinction_falloff=vec4f(.0005,.00025,0,0);f.primary_scattering_g=vec4f(0,0,0,f.primary_scattering_g.w);
   let q=fog_sparse_world_event_channel(origin,d,2000.0,false,f,&volumes,wind,gust,gustSampler,&seed,hero);
   out[base]=vec4f(f32(hero),f32(q.kind),0,1);if q.kind==2u{return;}
   let flight=select(2000.0,q.t,q.kind==1u);var airSeed=seed^0x37c419adu;
   let a=sparse_air_flight(origin,d,flight,fog_fixture_air(),trans,multi,lutSampler,&airSeed);if !a.valid{return;}
   out[base+1u]=vec4f(select(initialScale*a.transmittance,vec3f(0),q.kind==1u),1);
   out[base+2u]=vec4f(initialScale*a.source,1);out[base+3u]=vec4f(select(vec3f(0),initialScale*a.transmittance*emission,q.kind==1u),1);return;
 }
 var q: FogSparseEvent;var secondKind=0u;var incoming=d;
 if mode==0u{
   q=fog_sparse_world_event_channel(origin,d,1.0,false,f,&volumes,wind,gust,gustSampler,&seed,hero);
   let first=q.kind;
   if first==0u{let second=fog_sparse_hero_step(chosen.key,true,&seed);if !second.valid||second.channel!=hero{return;}pathScale*=second.scale;q=fog_sparse_world_event_channel(origin+d,d,2.0,false,f,&volumes,wind,gust,gustSampler,&seed,second.channel);secondKind=q.kind;}
   // Same actual selected channel, probability 1 on second segment. The
   // independent analytic E[T] detects double compensation immediately.
   out[base]=vec4f(f32(hero),f32(q.kind),f32(first),1);
 }else{
   f.primary_extinction_falloff.w=.5;f.height_range_and_flags.x=0.0;incoming=vec3f(0,1,0);
   q=fog_sparse_world_event_channel(vec3f(0),incoming,FOG_EVENT_INFINITY,true,f,&volumes,wind,gust,gustSampler,&seed,hero);
   out[base]=vec4f(f32(hero),f32(q.kind),0,1);
 }
 if q.kind==2u{return;}
 out[base+1u]=vec4f(pathScale*f32(q.kind==0u),1);
 out[base+2u]=vec4f(pathScale*emission*f32(q.kind==1u),1);
 if q.kind==1u{let phase=fog_sparse_phase(q,incoming,f,&volumes,wind,gust,gustSampler,&seed);out[base+3u]=vec4f(phase.weight,f32(phase.valid));}
}
`;
export async function runFogRgbHeroGpu(){
 const W=96,H=64,renderer=new Renderer({autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},imageTextureKernels:await evaluationImageKernels()});
 const old=FogView.prototype.encode;let target,output,read,seen=null;const errors=[];
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});renderer.resize(W,H);renderer.temporal_jitter_enabled=false;renderer.bloom_enabled=false;renderer.fsr3_enabled=false;
  const dev=renderer.device;dev.addEventListener("uncapturederror",e=>errors.push(e.error.message));const scene=new Scene();scene.physical_environment.setSolarEnabled(true);scene.physical_environment.setSun([0,1,0],[1,1,1]);
  scene.volumetrics.configureHeight({enabled:true,froxelEnabled:true,froxelQuality:"performance",scattering:[.25,.125,0],extinction:[.5,.25,0],heightFalloff:0,baseHeight:0,startDistance:0,froxelMaxDistance:20,maxOpacity:1,emissiveColor:[.1,.2,.3],skyContribution:0,solarLighting:true,localLighting:false,shadows:false,g:.58,noiseStrength:0,temporalBlend:0});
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
  const a=new Float32Array(read.getMappedRange()),stats=[];const emission=[.1,.2,.3];
  for(let mode=0;mode<4;mode++){
   const channels=[0,0,0],sums=[Array(3).fill(0),Array(3).fill(0),Array(3).fill(0)];let collisions=0,phaseError=0;
   for(let i=0;i<N;i++){
    const p=(mode*N+i)*WORDS,hero=a[p],kind=a[p+1];assert.equal(a[p+3],1,"actual source/hero publication");assert.ok(kind===0||kind===1,`actual RGB event pending mode=${mode} lane=${i} kind=${kind}`);
    if(mode===2){assert.equal(hero,3);assert.equal(a[p+2],2,"gray-only caller must not approximate actual chromatic source");}
    else{assert.ok(Number.isInteger(hero)&&hero>=0&&hero<3);channels[hero]++;}
    collisions+=Number(kind===1);assert.equal(a[p+7],1);
    for(let k=0;k<3;k++){
     sums[0][k]+=a[p+4+k];sums[1][k]+=a[p+8+k];sums[2][k]+=a[p+12+k];
     if(mode!==2&&k!==hero){assert.equal(a[p+4+k],0);assert.equal(a[p+8+k],0);assert.equal(a[p+12+k],0);}
    }
    if(mode===3){assert.equal(a[p+11],1);assert.equal(a[p+15],1);}
    else if(kind===1){assert.equal(a[p+15],1);const w=mode===2?[.5,.25,0]:[0,1,2].map(k=>k===hero ? .5 : 0);for(let k=0;k<3;k++)phaseError=Math.max(phaseError,Math.abs(a[p+12+k]-w[k]));}
   }
   if(mode!==2)assert.ok(channels.every(c=>Math.abs(c/N-1/3)<.025),"actual independent channel proposal distribution");
   if(mode<3)assert.ok(phaseError<.00005,"actual selected constituent phase/PDF weight");
   const means=sums.map(v=>v.map(x=>x/N));
   if(mode<2){const expected=(mode===0?[1.5,.75,0]:[1,.5,0]).map(t=>Math.exp(-t));for(let k=0;k<3;k++){assert.ok(Math.abs(means[0][k]-expected[k])<.06,`actual persistent hero analytic T mode=${mode} channel=${k}`);assert.ok(Math.abs(means[1][k]-emission[k]*(1-expected[k]))<.018,`actual source weighting mode=${mode} channel=${k}`);}}
   if(mode===2)assert.ok(means[0].every(v=>Math.abs(v-Math.exp(-1))<.035),"unchanged gray analytic T");
   stats.push({mode,channels,collisions,phaseError,means});
  }
  const rp=N*MODES*WORDS,truth=[0,1,2].map(j=>Array.from(a.slice(rp+4*j,rp+4*j+3))),coarseAir=Array.from(a.slice(rp+12,rp+15)),measured=stats[3].means;
  assert.ok(truth[1].some(v=>v>0),"actual positive additive atmospheric source required");
  for(let k=0;k<3;k++){
   assert.ok(Math.abs(coarseAir[k]-truth[1][k])<=Math.max(1e-6,Math.abs(truth[1][k])*.002),"independent Air source convergence");
   assert.ok(Math.abs(measured[0][k]-truth[0][k])<.06,"joint RGB gas+Air analytic T");
   assert.ok(Math.abs(measured[1][k]-truth[1][k])<=Math.max(.00002,Math.abs(truth[1][k])*.12),"joint RGB conditional actual Air source");
   assert.ok(Math.abs(measured[2][k]-truth[2][k])<=.018,"joint RGB actual gas emission");
  }
  read.unmap();assert.equal(errors.length,0,errors.join(";"));return {ok:true,scope:"actual current chromatic FogView, persistent one-time hero channel inverse probability, two segments, true escape, selected phase, unchanged gray and conditional RGB Air; one independent diagnostic sample field",actual:seen.actual,N,stats,truth,coarseAir,gpuErrors:errors};
 }finally{FogView.prototype.encode=old;output?.destroy();read?.destroy();target?.destroy();renderer.destroy();}
}
