/** Actual production phase-free fog publication and same-buffer directional consumer.
 * Fixed finite two-room control: one point source, a real opaque partition,
 * no sky/sun/history, RGB extinction; old camera-direction output vs exact
 * event evaluator on the actual current source field. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {PointLight} from "../../.test-dist/light/PointLight.js";
import {FogView} from "../../.test-dist/render/environment/FogView.js";
import {FOG_INCIDENT_READ_WGSL} from "../../.test-dist/shaders/atmosphere/fog_incident.js";
import {FOG_TYPES_AND_SAMPLING_WGSL} from "../../.test-dist/shaders/atmosphere/height_fog.js";
import {ATMOSPHERE_RUNTIME_WGSL} from "../../.test-dist/shaders/atmosphere/runtime.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";
const check=(v,m)=>{if(!v)throw new Error(m);};
const hg=(g,c)=>(1-g*g)/(4*Math.PI*Math.pow(1+g*g-2*g*c,1.5));
export async function runFogDirectionalIncidentGpu(){
  const W=160,H=120,renderer=new Renderer({enableVsm:true,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},imageTextureKernels:await evaluationImageKernels()});
  const errors=[];let target,seen=null;const original=FogView.prototype.encode;
  try{
    await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});renderer.resize(W,H);
    const device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
    renderer.temporal_jitter_enabled=false;renderer.bloom_enabled=false;renderer.fsr3_enabled=false;
    renderer.setScreenSpaceReflectionsSettings({enabled:true,reflectionResolution:"full-rate",maxRoughness:.5,temporalStability:0,strength:1});
    renderer.setGlobalIlluminationSettings({enabled:false});
    const scene=new Scene();scene.physical_environment.setSolarEnabled(false);
    scene.volumetrics.configureHeight({enabled:true,froxelEnabled:true,froxelQuality:"performance",scattering:[.04,.03,.02],extinction:[.05,.10,.20],heightFalloff:0,startDistance:0,froxelMaxDistance:20,skyContribution:0,solarLighting:false,localLighting:true,shadows:false,g:.58,noiseStrength:0,temporalBlend:0});
    const wallMat=new StandardMaterial();wallMat.roughness_factor=1;wallMat.diffuse_color.set(.2,.2,.2,1);
    const wall=Mesh.from(new BoxGeometry(.3,8,14),wallMat);wall.position.set(0,1,-2);wall.castShadow=true;scene.add(wall);
    const mirrorMat=new StandardMaterial();mirrorMat.metallic_factor=1;mirrorMat.roughness_factor=.01;mirrorMat.diffuse_color.set(1,1,1,1);
    const mirror=Mesh.from(new BoxGeometry(12,7,.2),mirrorMat);mirror.position.set(0,1,-6);mirror.castShadow=false;scene.add(mirror);
    const light=new PointLight();light.position.set(-2,1,0);light.intensity=28;light.distance=12;light.casts_shadow=true;light.color.set(1,.4,.15,1);scene.add(light);
    const camera=new PerspectiveCamera({aspect:W/H,fov:60,near:.1,far:50});camera.position.set(0,1,7);camera.lookAt({x:0,y:1,z:-2});camera.update();
    target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
    const view=renderer.createView({scene,camera,target,temporal:false,fixedExposure:1});
    FogView.prototype.encode=function(command,frame,environment,...rest){
      const actual=original.call(this,command,frame,environment,...rest);
      if(actual&&frame.incidentBuffer)seen={frame,environment,actual};
      return actual;
    };
    await renderer.prepare(scene);const deadline=performance.now()+90000;
    while(!seen||seen.actual!=="inline"){
      renderer.render(view);await new Promise(r=>setTimeout(r,8));check(performance.now()<deadline,"actual direction source/inline visibility not ready");
    }
    await device.queue.onSubmittedWorkDone();
    const {frame,environment,actual}=seen;check(frame.directionalIncident&&frame.rgbExtinction,"actual directional+RGB medium not admitted");
    const code=`
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
@group(0) @binding(0) var<storage,read> fog_incident:array<u32>;
@group(0) @binding(1) var<uniform> fog:FogParameters;
@group(0) @binding(2) var<uniform> env:PhysicalEnvironmentParameters;
@group(0) @binding(3) var trans_lut:texture_2d<f32>;
@group(0) @binding(4) var sky_view_lut:texture_2d<f32>;
@group(0) @binding(5) var lut_sampler:sampler;
@group(0) @binding(6) var camera_scatter:texture_3d<f32>;
@group(0) @binding(7) var<storage,read_write> output:array<vec4f>;
${FOG_INCIDENT_READ_WGSL}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u){
  let dims=vec3u(fog.grid_dims_and_far.xyz);let i=id.x;
  let x=select(dims.x/4u,dims.x*3u/4u,(i&1u)!=0u);
  let p=vec3u(x,dims.y/2u,dims.z*(4u+i/2u)/10u);
  let uv=(vec2f(p.xy)+0.5)/vec2f(dims.xy);
  let clip=fog.inv_view_proj*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),1.0,1.0);
  let view=normalize(clip.xyz/clip.w-fog.camera_world_and_near.xyz);
  let a=fog_inc_eval(p,dims,vec3f(1.0,0.0,0.0),fog,env,trans_lut,sky_view_lut,lut_sampler);
  let b=fog_inc_eval(p,dims,vec3f(-1.0,0.0,0.0),fog,env,trans_lut,sky_view_lut,lut_sampler);
  let c=fog_inc_eval(p,dims,view,fog,env,trans_lut,sky_view_lut,lut_sampler);
  let o=fog_incident[2]+fog_inc_cell_id(p,dims)*16u;let head=fog_incident[o];let valid=fog_incident[o+1u];
  var coeff=vec3f(0.0);var g=0.0;var direction=vec3f(0.0);var next=FOG_INCIDENT_NONE;
  if head<fog_incident[1]{let e=fog_incident[4]+head*12u;coeff=fog_inc_read3(e);direction=fog_inc_read3(e+4u);g=bitcast<f32>(fog_incident[e+7u]);next=fog_incident[e+3u];}
  output[i*8u]=a;output[i*8u+1u]=b;output[i*8u+2u]=c;output[i*8u+3u]=textureLoad(camera_scatter,vec3i(p),0);
  output[i*8u+4u]=vec4f(coeff,g);output[i*8u+5u]=vec4f(direction,f32(next==FOG_INCIDENT_NONE));output[i*8u+6u]=vec4f(fog_inc_read3(o+12u),f32(valid));
  output[i*8u+7u]=vec4f(vec3f(p),f32(head==FOG_INCIDENT_NONE));
}`;
    const pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
    const out=device.createBuffer({size:8*8*16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),read=device.createBuffer({size:8*8*16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:frame.incidentBuffer}},{binding:1,resource:{buffer:frame.parametersBuffer}},{binding:2,resource:{buffer:environment.parameters}},{binding:3,resource:environment.luts.views.transmittance},{binding:4,resource:environment.atmosphereView?.skyView??environment.luts.views.worldSkyView},{binding:5,resource:environment.luts.sampler},{binding:6,resource:frame.scatterView},{binding:7,resource:{buffer:out}}]});
    const enc=device.createCommandEncoder(),pass=enc.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(8);pass.end();enc.copyBufferToBuffer(out,0,read,0,read.size);device.queue.submit([enc.finish()]);await read.mapAsync(GPUMapMode.READ);
    const values=Array.from(new Float32Array(read.getMappedRange()));read.unmap();read.destroy();out.destroy();
    const rows=Array.from({length:8},(_,i)=>Array.from({length:8},(_,j)=>values.slice((i*8+j)*4,(i*8+j+1)*4)));
    const positive=rows.filter(r=>r[0][3]===1&&r[4][0]>1e-6&&r[5][3]===1);
    const blocked=rows.filter(r=>r[0][3]===1&&r[7][3]===1);
    check(positive.length>0&&blocked.length>0,"actual visible and blocked source controls missing "+JSON.stringify(rows));
    for(const r of positive){
      const coeff=r[4],g=coeff[3],dir=r[5];
      // Sky and sun are absent. A single actual event has independent exact HG
      // ratio; any isotropic residual cancels in the directional difference.
      for(let c=0;c<3;c++){const expected=coeff[c]*(hg(g,dir[0])-hg(g,-dir[0]));check(Math.abs((r[0][c]-r[1][c])-expected)<=Math.max(2e-6,Math.abs(expected)*.003),"actual HG source mismatch");check(Math.abs(r[2][c]-r[3][c])<=Math.max(2e-5,Math.abs(r[2][c])*.003),"camera source mismatch");}
      check(r[6][0]<r[6][1]&&r[6][1]<r[6][2],"actual RGB extinction collapsed");
    }
    check(errors.length===0,"GPU errors "+errors.join(";"));
    return {ok:true,actual,positive:positive.length,blocked:blocked.length,rows,gpuErrors:errors};
  }finally{FogView.prototype.encode=original;target?.destroy();renderer.destroy();}
}
