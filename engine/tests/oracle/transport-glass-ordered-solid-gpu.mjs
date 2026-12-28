import assert from "node:assert/strict";
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {DrawSide} from "../../.test-dist/material/enums.js";
import {TextureImage,Texture} from "../../.test-dist/texture/Texture.js";
import {configureAuthoredDeltaGlass} from "../../.test-dist/material/InternalAuthoredHeightMaterial.js";
import {SolidGlassRefractionPass} from "../../.test-dist/render/lighting/SolidGlassRefractionPass.js";
import {GlassSecondaryTransport} from "../../.test-dist/render/lighting/GlassSecondaryTransport.js";
import {SecondaryTransport} from "../../.test-dist/render/gi/SecondaryTransport.js";
import {GiSceneMaterials} from "../../.test-dist/render/gi/GiSceneMaterials.js";
import {GI_SCENE_RAY_WGSL,GI_SCENE_HIT_BYTES} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_WGSL} from "../../.test-dist/shaders/gi/gi_scene_material.js";
import {giForwardPathWgsl} from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import {RESIDENT_CLUSTER_WGSL} from "../../.test-dist/gpu/ResidentClusterAbi.js";
import {VIEW_GEOMETRY_WGSL} from "../../.test-dist/gpu/ViewGeometryAbi.js";
import {GPU_INSTANCE_RECORD_WGSL} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";
import {decodeFloat16} from "../../.test-dist/core/Float16.js";

const W=160,H=120,PIXELS=W*H,WORDS=128,PITCH=256*Math.ceil(W*8/256),THICKNESS=.25,IOR=1.5,TINT=[.8,.9,.95],SIGMA=[.8,.35,.12],TOL=.025;
const base=GI_SCENE_RAY_WGSL+GI_SECONDARY_MATERIAL_WGSL+`
struct GlassFrame {invVP:mat4x4f,vp:mat4x4f,camera:vec4f,dims:vec4u,batch:vec4u}
struct Audit {
 identity:vec4u,geometry:vec4u,ray:vec4f,tint:vec4f,sigma:vec4f,origin:vec4f,entry:vec4f,
 interval:vec4f,counters:vec4u,terminal:vec4f,outgoing:vec4f,proof:vec4f,diag0:vec4u,diag1:vec4u,diag2:vec4u,diag3:vec4u,diag4:vec4u,diag5:vec4u,after:vec4u,finalPath:vec4u,finalMedium:vec4u,finalLocal:vec4f,lastHit:vec4u,lastRayOrigin:vec4f,lastRayDirection:vec4f,lastRayRules:vec4u,lastPhysicalOrigin:vec4f,guidePrimary:vec4f,guideNormal:vec4f,guideLocal:vec4f,guideEnd:vec4f,guideIdentity:vec4u
}
@group(0) @binding(0) var<uniform> cfg:GlassFrame;
@group(0) @binding(1) var<storage,read> tiles:array<u32>;
@group(0) @binding(2) var<uniform> actual:vec4u;
@group(0) @binding(3) var<storage,read_write> records:array<Audit>;
fn pixel(i:u32)->vec2u{
 let packed=tiles[cfg.batch.x+i];return vec2u(packed&65535u,packed>>16u);
}
fn record_at(i:u32)->u32{let p=pixel(i);if any(p>=cfg.dims.xy){return 0xffffffffu;}return p.y*cfg.dims.x+p.x;}
`;
const preQualifyCode=base+RESIDENT_CLUSTER_WGSL+VIEW_GEOMETRY_WGSL+GPU_INSTANCE_RECORD_WGSL+`
@group(0) @binding(4) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(5) var<storage,read> exact:array<GiSecondaryMaterial>;
@group(0) @binding(6) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(7) var depth:texture_depth_2d;
@group(0) @binding(8) var gbuf:texture_2d<u32>;
@group(0) @binding(9) var<storage,read> descriptors:array<u32>;
@group(0) @binding(10) var<storage,read> ordinals:array<u32>;
@group(0) @binding(11) var<storage,read> source_instances:array<EEngineInstanceRecord>;
fn diag_oct(p:u32)->vec3f{
 let e=unpack2x16snorm(p);var n=vec3f(e,1.0-abs(e.x)-abs(e.y));
 if n.z<0.0 {n=vec3f((1.0-abs(n.yx))*select(vec2f(-1),vec2f(1),n.xy>=vec2f(0)),n.z);}
 return normalize(n);
}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=actual.w||i>=arrayLength(&hits)||i>=arrayLength(&exact)/2u{return;}
 let at=record_at(i);if at==0xffffffffu{return;}let p=pixel(i);
 let z=textureLoad(depth,vec2i(p),0);let g=textureLoad(gbuf,vec2i(p),0);let key=view_geometry_key_decode(g.zw);
 let hit=hits[i];let m=exact[i];let kind=bitcast<u32>(m.glossy.w);let ray=rays[i];var issue=0u;
 if !(z>0.0&&z<=1.0){issue|=1u;}
 if !key.valid{issue|=2u;}if hit.identity.x!=1u{issue|=4u;}if m.energy.w!=1.0{issue|=8u;}if kind!=7u{issue|=16u;}
 var ord=0xffffffffu;var src=vec4u(0xffffffffu);var descriptorGeneration=0xffffffffu;
 if key.instance_slot>=arrayLength(&ordinals)||key.instance_slot>=arrayLength(&source_instances){issue|=32u;}
 else{
  ord=ordinals[key.instance_slot];let instance=source_instances[key.instance_slot];
  src.y=eengine_instance_product_table_slot(instance);src.z=eengine_instance_geometry_generation(instance);
  if hit.identity.y!=ord{issue|=128u;}if hit.geometry.x!=src.y{issue|=256u;}if hit.geometry.y!=src.z{issue|=512u;}
 }
 if key.descriptor_slot>=descriptors[0]||descriptors[2]+key.descriptor_slot*COLD_CLUSTER_META_WORDS+3u>=arrayLength(&descriptors){issue|=64u;}
 else{
  let descriptorMeta=cold_cluster_meta_read(&descriptors,key.descriptor_slot);
  descriptorGeneration=descriptorMeta.generation;src.x=cold_cluster_product(descriptorMeta);src.w=descriptorMeta.cluster_id;
  if descriptorGeneration==0u{issue|=64u;}if hit.geometry.x!=src.x{issue|=256u;}if hit.geometry.w!=src.w{issue|=1024u;}
 }
 let local=bitcast<u32>(hit.uvUnknown.w)&127u;if local!=key.primitive{issue|=2048u;}
 let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;let clip=cfg.vp*vec4f(point,1);let zz=clip.z/clip.w;
 let a=bitcast<u32>(z);let b=bitcast<u32>(zz);let error=max(a,b)-min(a,b);if !(zz>0.0&&zz<=1.0&&error<=32u){issue|=4096u;}
 let facing=normalize(hit.attributes.geometric.xyz);var mapped=diag_oct(g.x);if dot(mapped,facing)<0.0{mapped=-mapped;}
 if !(dot(mapped,-ray.directionFar.xyz)>0.0){issue|=8192u;}
 records[at].diag0=vec4u(1u,hit.identity.x,bitcast<u32>(m.energy.w),kind);
 records[at].diag1=vec4u(g.z,g.w,hit.identity.y,ord);
 records[at].diag2=hit.geometry;records[at].diag3=src;
 records[at].diag4=vec4u(key.primitive,local,error,issue);
 records[at].diag5=vec4u(a,b,descriptorGeneration,bitcast<u32>(hit.surface.w));
}
`;
const firstCode=base+`
@group(0) @binding(4) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(5) var<storage,read> exact:array<GiSecondaryMaterial>;
@group(0) @binding(6) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(7) var<storage,read> origins:array<vec4f>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=actual.w||i>=arrayLength(&hits)||i>=arrayLength(&exact)/2u{return;}
 let hit=hits[i];let m=exact[i];let at=record_at(i);if at==0xffffffffu{return;}
 records[at].after=vec4u(hit.identity.x,bitcast<u32>(m.energy.w),bitcast<u32>(m.glossy.w),bitcast<u32>(origins[i].w));
 if hit.identity.x!=1u||m.energy.w!=1.0||bitcast<u32>(m.glossy.w)!=7u{return;}
 let tail=exact[arrayLength(&exact)/2u+i];let ray=rays[i];
 records[at].identity=vec4u(1u,hit.identity.y,hit.identity.z,hit.identity.w);records[at].geometry=hit.geometry;
 records[at].ray=vec4f(ray.directionFar.xyz,hit.surface.w);records[at].tint=tail.diffuse;records[at].sigma=tail.specular;
 records[at].origin=origins[i];records[at].entry=vec4f(ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x,tail.normal.x);
}`;
const continuedCode=base+giForwardPathWgsl(true,false)+`
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
@group(0) @binding(4) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(5) var<storage,read> exact:array<GiSecondaryMaterial>;
@group(0) @binding(6) var<storage,read> pathMap:array<u32>;
@group(0) @binding(7) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(8) var<storage,read> paths:array<FgiPath>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=actual.w||lane>=arrayLength(&pathMap){return;}let i=pathMap[lane];if i>=arrayLength(&paths){return;}
 let at=record_at(i);if at==0xffffffffu||records[at].identity.x!=1u{return;}
 let hit=hits[lane];let m=exact[lane];let path=paths[i];let ray=rays[lane];
 records[at].lastHit=vec4u(hit.identity.x,hit.identity.y,hit.geometry.z,bitcast<u32>(m.energy.w));
 records[at].lastRayOrigin=ray.originNear;records[at].lastRayDirection=ray.directionFar;records[at].lastRayRules=ray.rules;records[at].lastPhysicalOrigin=path.position;
 if path.medium.header.x>0u{
  let bId = path.medium.boundaries[0].identity;
  let same = bId.x == records[at].identity.y && bId.y != 0u && bId.z == records[at].geometry.x && bId.w == records[at].geometry.y;
  let source=hit.identity.x==1u&&hit.identity.y==records[at].identity.y&&hit.identity.z==records[at].identity.z&&all(hit.geometry.xy==records[at].geometry.xy);
  records[at].counters.x+=1u;
  if !same||!source||path.medium.header.x!=1u||path.medium.header.z!=1u||hit.surface.w!=0.0{records[at].counters.y+=1u;}
  records[at].counters.w=path.medium.header.y;
  let p=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
  let dist=length(p-path.position.xyz);let expect=0.25/abs(ray.directionFar.z);
  records[at].interval.x=max(records[at].interval.x,abs(dist-expect));
  if records[at].counters.x==1u{records[at].interval.y=dist;records[at].interval.z=abs(ray.directionFar.z);}
 }
 if hit.identity.x==1u&&m.energy.w==2.0&&bitcast<u32>(m.glossy.w)==4u{
  records[at].counters.z+=1u;
  if path.medium.header.x!=0u||path.medium.header.z!=1u{records[at].counters.y+=1u;}
  if path.state.z==2u&&records[at].counters.x==1u{
   records[at].terminal=vec4f(path.throughput.rgb,path.position.w);
   records[at].proof=vec4f(m.emission.rgb,1.0);
  }
 }
}`;
const outputCode=base+giForwardPathWgsl(true,false)+`
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
@group(0) @binding(4) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(5) var<storage,read> paths:array<FgiPath>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=actual.w||i>=arrayLength(&outgoing){return;}let at=record_at(i);
 if at!=0xffffffffu{
  let z=bitcast<f32>(records[at].diag5.x);if records[at].diag0.x!=1u||!(z>0.0&&z<=1.0){return;}
  records[at].outgoing=outgoing[i];
  if i<arrayLength(&paths){let p=paths[i];records[at].finalPath=p.state;records[at].finalMedium=p.medium.header;records[at].finalLocal=p.local;}
  let n=cfg.batch.y;
  if arrayLength(&outgoing)>=6u*n{
    records[at].guidePrimary=outgoing[n+i];records[at].guideNormal=outgoing[2u*n+i];records[at].guideLocal=outgoing[3u*n+i];records[at].guideEnd=outgoing[4u*n+i];records[at].guideIdentity=bitcast<vec4u>(outgoing[5u*n+i]);
  }
 }
}`;
const close=(a,b,t)=>Math.abs(a-b)<=t;
function physicalTransmission(cosI,sigma,tint){
 const ct=Math.sqrt(1-(1-cosI*cosI)/(IOR*IOR));
 const rs=(cosI-IOR*ct)/(cosI+IOR*ct),rp=(IOR*cosI-ct)/(IOR*cosI+ct),r=(rs*rs+rp*rp)/2;
 const beer=Math.exp(-sigma*THICKNESS/ct);
 return tint*(1-r)*(1-r)*beer/(1-r*r*beer*beer);
}
export async function runTransportGlassOrderedSolidGpu(){
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,autoExposure:false,fixedExposure:1,
  globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 const oldGlass=SolidGlassRefractionPass.prototype.encode,oldAdapter=GlassSecondaryTransport.prototype.encode,oldSecondary=SecondaryTransport.prototype.encode,oldMaterials=GiSceneMaterials.prototype.encode,oldPreparePrimary=SecondaryTransport.prototype.preparePrimary;
 let device,prevTexture,target,probe,read,outputRead,pendingRead,countRead,motionRead,guideMotion,preQualifyPipe,firstPipe,continuedPipe,outputPipe,active=null,continuation=null,captured=0,preExposure=1,leaseSerial=0,actualSolution=false;
 let previousActualVP=null,currentActualVP=null,currentGuidePrev=null,staticMotionResult=null,motionStage=0;
 let historyStage=0,historyCaptured=false,historySupport=null,originalResult=null;
 const historyA=[],historyB=[],historySource=[];let lastCandidate=false,lastAdapterObject=null,lastSecondaryOwner=null,finalHistoryResult=null,retiredGuide=null,retiredHistory=null;
 const errors=[];let frames=0,last=null;
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
  prevTexture=device.createTexture;device.createTexture=function(d){return prevTexture.call(this,{...d,usage:d.usage|GPUTextureUsage.COPY_SRC});};
  const pipeline=async(code,label)=>{const module=device.createShaderModule({code,label});const info=await module.getCompilationInfo();assert.equal(info.messages.filter(x=>x.type==="error").length,0,info.messages.map(x=>x.message).join("\n"));return device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"main"}});};
  [preQualifyPipe,firstPipe,continuedPipe,outputPipe]=await Promise.all([pipeline(preQualifyCode,"solid pre-qualify actual source diagnosis"),pipeline(firstCode,"solid actual entry"),pipeline(continuedCode,"solid actual interface/Beer source"),pipeline(outputCode,"solid actual outgoing")]);
  probe=device.createBuffer({size:PIXELS*WORDS*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
  read=device.createBuffer({size:probe.size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  outputRead=device.createBuffer({size:PITCH*H,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  pendingRead=device.createBuffer({size:32,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  countRead=device.createBuffer({size:16,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  motionRead=device.createBuffer({size:PITCH*H,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  guideMotion=device.createTexture({size:[W,H],format:"rgba16float",usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  const binding=(binding,buffer,size)=>({binding,resource:{buffer,...(size===undefined?{}:{size})}});
  const dispatch=(cmd,pipe,adapter,args,extra)=>{
    const group=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[binding(0,adapter.params),binding(1,adapter.tiles),binding(2,args,16),binding(3,probe),...extra]});
    const pass=cmd.gpu_encoder.beginComputePass({label:"read-only actual ordered solid audit"});pass.setPipeline(pipe);pass.setBindGroup(0,group);pass.dispatchWorkgroupsIndirect(args,0);pass.end();
  };
  GlassSecondaryTransport.prototype.encode=function(input,context,...rest){
    const prior=active;active={adapter:this,context,input};lastAdapterObject=this;lastSecondaryOwner=context.owner;
    if(historyStage){const q=context.worldQuery.query,m=context.worldQuery.fullMaterials?.materials;historySupport={currentAuthored:context.currentAuthoredOpticalContent,cache:!!context.cache,physical:!!context.physical,fog:!!context.fog?.enabled,source:context.environmentSource,direct:context.directEnvironment,wind:q?.hasWindGeometry,missing:q?.hasMissingSubtrees,alpha:q?.hasAlphaTestedGeometry,virtual:m?.virtual,secondaryVirtual:m?.secondaryVirtual};}
    try{return oldAdapter.call(this,input,context,...rest);}finally{active=prior;}
  };
  SecondaryTransport.prototype.preparePrimary=function(...args){
    const scratch=oldPreparePrimary.apply(this,args);if(active&&active.context.owner===this&&scratch&&!active.scratch)active.scratch=scratch;return scratch;
  };
  SecondaryTransport.prototype.encode=function(cmd,input,scratch){
    if(!active||active.context.owner!==this||!scratch)return oldSecondary.call(this,cmd,input,scratch);
    if(historyStage){const solved=oldSecondary.call(this,cmd,input,scratch);if(solved.encoded&&solved.outgoing&&solved.reason===null)actualSolution=true;return solved;}
    assert.equal(input.materials.secondaryRecordBytes,192);assert.equal(input.materials.secondaryDielectric,true);
    const c={cmd,input,scratch,adapter:active.adapter};const previous=continuation;continuation=c;
    try{
      dispatch(cmd,firstPipe,c.adapter,input.primaryArgs,[binding(4,input.primaryHits,input.count*GI_SCENE_HIT_BYTES),binding(5,input.primaryExactMaterials,input.count*192),binding(6,input.primaryRays),binding(7,input.primaryOrigins)]);
      const solved=oldSecondary.call(this,cmd,{...input,frameIndex:23},scratch); // one fixed actual phase; no winner override
      if(solved.encoded&&solved.outgoing&&solved.paths&&solved.reason===null){assert.equal(solved.opticalSamples,true,"actual optional optical guidance admitted on fixture");actualSolution=true;leaseSerial=input.worldQuery.epochs.leaseSerial;dispatch(cmd,outputPipe,c.adapter,input.primaryArgs,[binding(4,solved.outgoing,input.count*96),binding(5,solved.paths)]);}
      return solved;
    }finally{continuation=previous;}
  };
  GiSceneMaterials.prototype.encode=function(...args){
    const result=oldMaterials.apply(this,args),c=continuation;if(historyStage)return result;
    const [command,hits,,coverage,,count,,indirect,,,label,sharedPass,,,,,,sidecar]=args;
    if(active&&this===active.context.worldQuery.fullMaterials?.materials&&!coverage&&label==="Glass exact front"&&!sharedPass&&sidecar){
      const a=active,query=a.context.worldQuery.query;assert.ok(query&&indirect===a.adapter.args);
      const texture=(binding,resource)=>({binding,resource});
      // The actual scratch is not yet passed to shared transport. Track
      // its current physical rays from the same owner, not another query.
      const scratch=a.scratch;
      assert.ok(scratch&&scratch.hits===hits&&scratch.exactMaterials===sidecar,"actual identical shared scratch");
      dispatch(command,preQualifyPipe,a.adapter,indirect,[binding(4,hits,count*GI_SCENE_HIT_BYTES),binding(5,sidecar,count*192),binding(6,scratch.rays[0]),
        texture(7,a.input.glassDepth.createView({aspect:"depth-only"})),texture(8,a.input.glassGbuf.createView()),binding(9,a.context.descriptorHeap),binding(10,query.physicalOrdinalBuffer),binding(11,a.context.sourceInstances)]);
    }
    if(!c||this!==c.input.materials||command!==c.cmd||coverage||label!=="Shared secondary"||sharedPass||sidecar!==c.scratch.exactMaterials)return result;
    const parity=c.scratch.args.indexOf(indirect);assert.ok(parity>=0,"actual current compact wave identity");
    dispatch(command,continuedPipe,c.adapter,indirect,[binding(4,hits,count*GI_SCENE_HIT_BYTES),binding(5,sidecar,count*192),binding(6,c.scratch.maps[parity]),binding(7,c.scratch.rays[parity]),binding(8,c.scratch.paths)]);
    return result;
  };
  SolidGlassRefractionPass.prototype.encode=function(input){
    if(!input.sharedTransport)return oldGlass.call(this,input);assert.equal(input.width,W,"actual internal fixture width");assert.equal(input.height,H,"actual internal fixture height");input.command.clearBuffer(probe);actualSolution=false;
    currentActualVP=Array.from(input.viewProjection);currentGuidePrev=motionStage===0?currentActualVP:previousActualVP;
    const ok=oldGlass.call(this,{...input,enableStaticOpticalHistory:historyStage>0,opticalVirtualMotionOut:guideMotion,prevViewProjection:Float32Array.from(currentGuidePrev),revertOpticalVmotion:false});if(!ok||!actualSolution)return ok;
    const receipt=this.lastOpticalPendingEvidence;assert.equal(receipt?.commandId,input.command.id,"actual same-command product");
    const enc=input.command.gpu_encoder;
    if(historyStage&&historyStage!==3&&!receipt.historyCandidate)return ok;
    lastCandidate=receipt.historyCandidate===true;
    if(!historyStage){enc.copyBufferToBuffer(probe,0,read,0,read.size);enc.copyTextureToBuffer({texture:guideMotion},{buffer:motionRead,bytesPerRow:PITCH},[W,H]);}
    enc.copyBufferToBuffer(receipt.buffer,0,pendingRead,0,32);enc.copyBufferToBuffer(receipt.countBuffer,0,countRead,0,16);
    enc.copyTextureToBuffer({texture:input.outputHdr},{buffer:outputRead,bytesPerRow:PITCH},[W,H]);preExposure=input.preExposure;captured++;historyCaptured=historyStage>0;return ok;
  };
  renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.setToneMapping("neutral");
  target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);
  const black=new TextureImage();black.width=black.height=8;black.depth=1;black.data_type="float32";black.color_space=2;
  const px=new Float32Array(8*8*4);for(let i=0;i<64;i++)px[i*4+3]=1;black.source=px.buffer;scene.lights.environment=Texture.from(black);
  const dielectric=new StandardMaterial();dielectric.diffuse_color.set(...TINT,1);dielectric.draw_side=DrawSide.Double;dielectric.roughness_factor=0;dielectric.transmission_factor=1;dielectric.ior_factor=IOR;
  dielectric.thickness_factor=THICKNESS;dielectric.attenuation_color.set(...SIGMA.map(x=>Math.exp(-x)),1);dielectric.attenuation_distance=1;configureAuthoredDeltaGlass(dielectric);
  const slab=Mesh.from(new BoxGeometry(1.6,1.6,THICKNESS),dielectric);slab.position.set(0,0,0);scene.add(slab);
  const white=new StandardMaterial();white.is_unlit=true;white.diffuse_color.set(1,1,1,1);white.draw_side=DrawSide.Double;
  const back=Mesh.from(new BoxGeometry(4,4,.02),white);back.position.set(0,0,-1);back.castShadow=false;scene.add(back);
  // Actual mirror-return endpoint only for far-right peripheral rays, never
  // the original 96x72 analytic transmission ROI or primary camera cone.
  const reflectedTarget=Mesh.from(new BoxGeometry(.18,3,.02),white);reflectedTarget.position.set(.59,0,1.5);reflectedTarget.castShadow=false;scene.add(reflectedTarget);
  const camera=new PerspectiveCamera({aspect:W/H,fov:18,near:.05,far:20});camera.position.set(0,0,2);camera.lookAt({x:0,y:0,z:0});camera.update();
  const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});await renderer.prepare(scene);
  const deadline=performance.now()+150000;
  while(performance.now()<deadline){
    const f0=renderer.frame_count,c0=captured;
    while(renderer.frame_count===f0&&performance.now()<deadline){renderer.render(view);await new Promise(r=>setTimeout(r,4));}
    assert.ok(renderer.frame_count>f0,"actual ordered solid frame did not submit");await device.queue.onSubmittedWorkDone();frames++;assert.equal(errors.length,0,errors.join(";"));
    if(historyStage===4){
      if(lastAdapterObject?.valid===false&&lastSecondaryOwner?.opticalSampleOwner===null){
        assert.ok(retiredGuide?.valid===false&&retiredHistory?.valid===false,"old optional owners enter fence retirement on demand disappearance");
        const accounting=lastSecondaryOwner.graphics.resource_accounting;
        const ownerBytes=()=>{const a=accounting.snapshot().owners;return {
          guide:a["Current optical sample guidance"]?.buffer??0,
          history:a["Sparse static glass history"]?.buffer??0,
          adapter:a["Actual Glass primary adapter"]?.buffer??0
        };};
        const before=ownerBytes();await device.queue.onSubmittedWorkDone();
        await Promise.all([retiredGuide.retire(),retiredHistory.retire(),lastAdapterObject.retire()]);
        const after=ownerBytes();
        assert.deepEqual(after,{guide:0,history:0,adapter:0},"actual resource accounting, not nominal destroyed buffer size");
        return {...finalHistoryResult,zeroDemand:{accountedBeforeFence:before,accountedAfterFence:after,nominalRetiredGuideBytes:retiredGuide.byteLength,nominalRetiredHistoryBytes:retiredHistory.byteLength}};
      }
      continue;
    }
    if(captured===c0)continue;
    if(historyCaptured){
      await Promise.all([outputRead,pendingRead,countRead].map(b=>b.mapAsync(GPUMapMode.READ)));
      const counters=Array.from(new Uint32Array(countRead.getMappedRange())),pending=Array.from(new Uint32Array(pendingRead.getMappedRange())),out=new DataView(outputRead.getMappedRange());
      const sums=[0,0,0];for(let y=24;y<96;y++)for(let x=32;x<128;x++)for(let k=0;k<3;k++)sums[k]+=decodeFloat16(out.getUint16(y*PITCH+x*8+k*2,true))/preExposure;
      const means=sums.map(s=>s/(96*72));
      for(const b of [outputRead,pendingRead,countRead])b.unmap();
      const row={frame:frames,candidate:lastCandidate,sourceCurrent:historySupport?.currentAuthored,freshDemand:counters[0],positive:counters[1],fresh:pending[1],reused:counters[3],unresolved:pending[0],continuation:pending[2],reuseReceipt:pending[3],provisionalIncident:pending[4],means};
      assert.equal(row.positive,row.fresh+row.reused,"actual fresh/reconstructed receiver equation "+JSON.stringify(row));assert.equal(row.reused,row.reuseReceipt);assert.equal(row.provisionalIncident,0,"exact ordered-solid fixture does not admit provisional incident");assert.equal(row.unresolved+row.continuation+counters[2],0,JSON.stringify(row));assert.ok(row.positive>0);
      if(historyStage<3){
        const list=historyStage===1?historyA:historyB;list.push(row);
        // Pre-fixed eight fresh observations and all four exploitation phases.
        if(list.length<=8)assert.equal(row.reused,0,"no reuse before eight real independent observations");
        assert.ok(means.every((v,k)=>Math.abs(v-originalResult.analytic[k])<=TOL),"physical ROI at reconstructed sample phase "+JSON.stringify(row));
        if(list.length<12)continue;
        assert.ok(list.slice(8).every(r=>r.reused>r.positive*.60&&r.fresh<r.positive*.40),"meaningful actual new path reduction "+JSON.stringify(list));
        if(historyStage===1){
          // First changed camera publication with a warm estimator must be dense.
          historyStage=2;camera.position.set(.06,0,2);camera.lookAt({x:.06,y:0,z:0});camera.update();continue;
        }
        // Independently change real authored terminal material while history is warm
        // and the camera is fixed. Source truth is precisely black, no old mean.
        historyStage=3;white.diffuse_color.set(0,0,0,1);continue;
      }
      historySource.push(row);
      assert.equal(row.reused,0,"changed authored emission/reflectance cannot reuse old radiance "+JSON.stringify(row));
      // Ordinary rendering can temporarily draw the old physical publication
      // while the new authored source is compiling. It must be dense, not
      // historical. Only judge black when the real current publication arrives.
      if(!row.sourceCurrent){assert.equal(row.candidate,false,"pending source cannot admit static reconstruction");continue;}
      assert.ok(row.means.every(v=>Math.abs(v)<1e-5),"changed real terminal source must not leak historical white "+JSON.stringify(row));
      finalHistoryResult={...originalResult,scope:originalResult.scope+"; optional static sparse estimates, real fresh work and independent camera/source reset",staticHistory:{support:historySupport,stableA:historyA,afterCamera:historyB,afterSource:historySource}};
      retiredGuide=lastSecondaryOwner.opticalSampleOwner;retiredHistory=lastAdapterObject.history;
      assert.ok(retiredGuide?.valid&&retiredHistory?.valid,"actual guide and sparse estimator are live before no-demand control");
      historyStage=4;slab.position.set(100,0,0);slab.updateMatrices();continue;
    }
    await Promise.all([read,outputRead,pendingRead,motionRead].map(b=>b.mapAsync(GPUMapMode.READ)));
    const mapped=read.getMappedRange(),u=new Uint32Array(mapped),f=new Float32Array(mapped),out=new DataView(outputRead.getMappedRange()),pendingWords=new Uint32Array(pendingRead.getMappedRange()),pending=pendingWords[0],motion=new DataView(motionRead.getMappedRange());
    assert.equal(pendingWords[4],0,"exact ordered-solid fixture does not admit provisional incident");
    const frontSummary={admitted:0,accepted:0,centralMissing:0,issues:{},after:{},examples:[],pendingAll:0,pendingExamples:[]};
    for(let y=0;y<H;y++)for(let x=0;x<W;x++){
      const b=(y*W+x)*WORDS;frontSummary.admitted+=u[b+48];frontSummary.accepted+=u[b];
      // The exact GLASS_SECONDARY_APPLY predicate, across every actual
      // admitted positive depth (not merely the fixed analytic central ROI).
      const z=f[b+68],outgoing=Array.from(f.slice(b+40,b+44));
      if(u[b+48]===1&&z>0&&z<=1&&(outgoing[3]!==2||!outgoing.slice(0,3).every(v=>Number.isFinite(v)&&v>=0))){
        frontSummary.pendingAll++;
        if(frontSummary.pendingExamples.length<16)frontSummary.pendingExamples.push({pixel:[x,y],pre:Array.from(u.slice(b+48,b+52)),rasterAndOrdinal:Array.from(u.slice(b+52,b+56)),geometry:Array.from(u.slice(b+56,b+60)),descriptorAndSource:Array.from(u.slice(b+60,b+64)),primitiveAndDepth:Array.from(u.slice(b+64,b+68)),depthAndWinding:Array.from(u.slice(b+68,b+72)),after:Array.from(u.slice(b+72,b+76)),actualOutgoing:outgoing,pathState:Array.from(u.slice(b+76,b+80)),mediumStack:Array.from(u.slice(b+80,b+84)),local:Array.from(f.slice(b+84,b+88)),lastHit:Array.from(u.slice(b+88,b+92)),lastRayOrigin:Array.from(f.slice(b+92,b+96)),lastRayDirection:Array.from(f.slice(b+96,b+100)),lastRayRules:Array.from(u.slice(b+100,b+104)),lastPhysicalOrigin:Array.from(f.slice(b+104,b+108)),intervals:u[b+32],stackErrors:u[b+33]});
      }
      if(x<32||x>=128||y<24||y>=96||u[b]===1)continue;
      frontSummary.centralMissing++;
      const bits=u[b+67],key=u[b+48]?"0x"+bits.toString(16):"not-admitted";
      frontSummary.issues[key]=(frontSummary.issues[key]??0)+1;
      const after=Array.from(u.slice(b+72,b+76));const ak=after.slice(0,3).join("/");frontSummary.after[ak]=(frontSummary.after[ak]??0)+1;
      if(frontSummary.examples.length<12)frontSummary.examples.push({pixel:[x,y],pre:Array.from(u.slice(b+48,b+52)),rasterAndOrdinal:Array.from(u.slice(b+52,b+56)),geometry:Array.from(u.slice(b+56,b+60)),descriptorAndSource:Array.from(u.slice(b+60,b+64)),primitiveAndDepth:Array.from(u.slice(b+64,b+68)),depthAndWinding:Array.from(u.slice(b+68,b+72)),after});
    }
    assert.equal(frontSummary.centralMissing,0,"actual front dielectric identity for every central sample: "+JSON.stringify({pendingPixels:pending,frontSummary,frames,captured}));
    const actual=[0,0,0],truth=[0,0,0],square=[0,0,0];let n=0,inside=0,direct=0,stackErrors=0,metricError=0,beerError=0,publishError=0,sourceError=0,multi=0,identityErrors=0;
    let opticalReflect=0,opticalTransmit=0,opticalEndpoint=0,opticalDirectionError=0,virtualCount=0,maxMotionError=0,maxVirtualPx=0;
    const project=(m,p)=>{const c=Array.from({length:4},(_,j)=>m[j]*p[0]+m[j+4]*p[1]+m[j+8]*p[2]+m[j+12]);return [.5+.5*c[0]/c[3],.5-.5*c[1]/c[3]];};
    for(let y=0;y<H;y++)for(let x=0;x<W;x++){
      const b=(y*W+x)*WORDS,off=y*PITCH+x*8;
      if(u[b]!==1||f[b+43]!==2)continue;
      const branch=f[b+111];assert.ok(branch===3||branch===4,"actual sampled first delta reflection or transmission");
      opticalReflect+=Number(branch===3);opticalTransmit+=Number(branch===4);
      for(let k=0;k<3;k++)assert.equal(u[b+108+k],u[b+24+k],"actual source point retained, not reconstructed from depth");
      const pdf=f[b+115],cos=Math.abs(f[b+10]),ct=Math.sqrt(1-(1-cos*cos)/(IOR*IOR)),rs=(cos-IOR*ct)/(cos+IOR*ct),rp=(IOR*cos-ct)/(IOR*cos+ct),r=(rs*rs+rp*rp)/2;
      opticalDirectionError=Math.max(opticalDirectionError,Math.abs(pdf-(branch===3?r:1-r)));
      const endType=u[b+123]?Math.trunc(f[b+123])&3:0,endDepth=Math.trunc(f[b+123])>>>2;
      if(endType){opticalEndpoint++;assert.ok(endDepth>0&&[1,2].includes(endType));if(endType===1){assert.equal(u[b+124],u[b+89],"actual terminal world ordinal");assert.equal(u[b+127],u[b+90],"actual terminal source primitive");}}
      const mv=Array.from({length:4},(_,k)=>decodeFloat16(motion.getUint16(off+k*2,true)));
      assert.ok(mv.every(Number.isFinite));
      if(branch===4)assert.equal(mv[2],0,"transmission is never relabelled a mirror correspondence");
      if(mv[2]>=.95){
        assert.equal(branch,3);assert.equal(endType,1);assert.equal(endDepth,1);
        const P=Array.from(f.slice(b+108,b+111)),N=Array.from(f.slice(b+112,b+115)),E=Array.from(f.slice(b+120,b+123));
        const d=E.reduce((a,v,k)=>a+(v-P[k])*N[k],0),virt=E.map((v,k)=>v-2*N[k]*d);
        const uv=project(currentGuidePrev,virt),expected=[(x+.5)/W-uv[0],(y+.5)/H-uv[1]];
        maxMotionError=Math.max(maxMotionError,Math.abs(mv[0]-expected[0])*W,Math.abs(mv[1]-expected[1])*H);
        maxVirtualPx=Math.max(maxVirtualPx,Math.hypot(mv[0]*W,mv[1]*H));virtualCount++;
      }
    }
    assert.ok(opticalReflect>0&&opticalTransmit>0&&opticalEndpoint>0&&opticalDirectionError<.00005,"actual optical path guide preserves independent delta proposals");
    assert.ok(virtualCount>0&&maxMotionError<.02,"independent actual planar mirror virtual motion "+JSON.stringify({virtualCount,maxMotionError,maxVirtualPx,motionStage}));
    if(motionStage===0)assert.ok(maxVirtualPx<.02,"static view correspondence has no invented motion");
    else assert.ok(maxVirtualPx>.2,"actual moved camera produces nonzero optical motion");
    // Fixed 96x72 interior support, all independent spatial outcomes retained,
    // including true black reflection and unbiased roulette termination.
    for(let y=24;y<96;y++)for(let x=32;x<128;x++){
      const b=(y*W+x)*WORDS;assert.equal(u[b],1,"actual front dielectric identity for every central sample");assert.equal(f[b+11],1,"true front winding");assert.equal(f[b+23],1,"true original camera origin");assert.ok(close(f[b+26],THICKNESS/2,1e-4)&&close(f[b+27],THICKNESS,1e-6),"actual box front geometry and authored intent");
      const rgb=Array.from(f.slice(b+40,b+43));assert.equal(f[b+43],2,"all actual glass paths complete");assert.ok(rgb.every(v=>Number.isFinite(v)&&v>=0));
      const cosI=Math.abs(f[b+10]);
      for(let k=0;k<3;k++){
        sourceError=Math.max(sourceError,Math.abs(f[b+12+k]-TINT[k]),Math.abs(f[b+16+k]-SIGMA[k]));
        actual[k]+=rgb[k];truth[k]+=physicalTransmission(cosI,SIGMA[k],TINT[k]);square[k]+=rgb[k]*rgb[k];
        const hdr=decodeFloat16(out.getUint16(y*PITCH+x*8+k*2,true));publishError=Math.max(publishError,Math.abs(hdr-rgb[k]*preExposure));
      }
      assert.ok(close(f[b+19],IOR,1e-6)&&close(f[b+15],1,1e-6),"actual IOR/source transmission");
      const intervals=u[b+32],errors=u[b+33];inside+=Number(intervals>0);multi+=Number(intervals>1);stackErrors+=errors;metricError=Math.max(metricError,f[b+28]);
      if(intervals>0&&u[b+35]!==leaseSerial)identityErrors++;
      if(f[b+47]===1){direct++;const survival=f[b+39],d=f[b+29];assert.ok(survival>0&&survival<=1,"actual termination probability");
        for(let k=0;k<3;k++){
          assert.ok(close(f[b+44+k],1,1e-6),"actual white unlit terminal");
          const expect=TINT[k]*Math.exp(-SIGMA[k]*d)/survival;
          beerError=Math.max(beerError,Math.abs(f[b+36+k]-expect),Math.abs(rgb[k]-expect));
        }
      }n++;
    }
    for(const b of [read,outputRead,pendingRead,motionRead])b.unmap();
    const means=actual.map(v=>v/n),expected=truth.map(v=>v/n),se=square.map((v,k)=>Math.sqrt(Math.max(0,v/n-means[k]*means[k])/n));
    last={frames,captured,pendingPixels:pending,frontSummary,samples:n,actual:means,analytic:expected,se,inside,direct,multi,stackErrors,identityErrors,metricError,sourceError,beerError,publishError,leaseSerial};
    assert.equal(frontSummary.pendingAll,pending,"exact pending optical lane receipt "+JSON.stringify(last));assert.equal(pending,0,JSON.stringify(last));assert.ok(inside>n*.8&&direct>n*.5&&multi>0,JSON.stringify(last));
    assert.equal(stackErrors+identityErrors,0,JSON.stringify(last));assert.ok(metricError<.0005&&sourceError<.00005&&beerError<.0005&&publishError<.002,JSON.stringify(last));
    assert.ok(means.every((v,k)=>Math.abs(v-expected[k])<=TOL),"pre-fixed analytic slab equivalence "+JSON.stringify(last));
    const guide={opticalReflect,opticalTransmit,opticalEndpoint,opticalDirectionError,virtualCount,maxMotionError,maxVirtualPx};
    if(motionStage===0){staticMotionResult=guide;previousActualVP=currentActualVP;motionStage=1;camera.position.set(.03,0,2);camera.lookAt({x:.03,y:0,z:0});camera.update();continue;}
    originalResult={ok:true,scope:"actual current closed solid .25m delta, independent Fresnel+Beer series, original central ROI, actual optical guides and physically reflected virtual endpoint on static/moved camera, distinct transmission",...last,opticalGuide:{static:staticMotionResult,moving:guide}};
    historyStage=1;continue;
  }
  throw new Error("Actual ordered solid product unavailable "+JSON.stringify({last,historyStage,historySupport,historyA,historyB,historySource}));
 }finally{
  GiSceneMaterials.prototype.encode=oldMaterials;SecondaryTransport.prototype.preparePrimary=oldPreparePrimary;SecondaryTransport.prototype.encode=oldSecondary;GlassSecondaryTransport.prototype.encode=oldAdapter;SolidGlassRefractionPass.prototype.encode=oldGlass;
  if(device&&prevTexture)device.createTexture=prevTexture;for(const b of [probe,read,outputRead,pendingRead,countRead,motionRead])b?.destroy();guideMotion?.destroy();target?.destroy();renderer.destroy();
 }
}
