import assert from "node:assert/strict";
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {DrawSide} from "../../.test-dist/material/enums.js";
import {TextureImage,Texture} from "../../.test-dist/texture/Texture.js";
import {configureAuthoredPortalMaterial} from "../../.test-dist/material/InternalAuthoredPortalMaterial.js";
import {createAuthoredDirectionalSky,evaluateAuthoredDirectionalSky} from "../../.test-dist/material/InternalAuthoredDirectionalSky.js";
import {SolidGlassRefractionPass} from "../../.test-dist/render/lighting/SolidGlassRefractionPass.js";
import {GlassSecondaryTransport} from "../../.test-dist/render/lighting/GlassSecondaryTransport.js";
import {SecondaryTransport} from "../../.test-dist/render/gi/SecondaryTransport.js";
import {GiSceneMaterials} from "../../.test-dist/render/gi/GiSceneMaterials.js";
import {GI_SCENE_RAY_WGSL,GI_SCENE_HIT_BYTES} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_WGSL} from "../../.test-dist/shaders/gi/gi_scene_material.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";
import {GLASS_RECEIVER_PIXEL_KEY_WGSL} from "../../.test-dist/shaders/lighting/glass_secondary_transport.js";
import {decodeFloat16} from "../../.test-dist/core/Float16.js";
const W=96,H=64,PIXELS=W*H,ROW=96,RECORD_BYTES=PIXELS*ROW,PITCH=256*Math.ceil(W*8/256);
function plane(id,half,reverse=false){
  return new Geometry({sourceId:id,indices:new Uint16Array(reverse?[0,2,1,0,3,2]:[0,1,2,0,2,3]),attributes:[
    {semantic:"position",data:new Float32Array([-half,-half,0,half,-half,0,half,half,0,-half,half,0]),componentCount:3},
    {semantic:"normal",data:new Float32Array(Array.from({length:4},()=>[0,0,reverse?-1:1]).flat()),componentCount:3},
    {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
  ]});
}

/** Native material result directly after the real production evaluator, before
 * reuse. Use the actual compact map and frozen Glass tile/batch state rather
 * than guessed pixel coordinates, winning source, or retired trace records. */
const structs=GI_SCENE_RAY_WGSL+GI_SECONDARY_MATERIAL_WGSL+`
struct GlassFrame {invVP:mat4x4f,vp:mat4x4f,camera:vec4f,dims:vec4u,batch:vec4u}
struct Audit {identity:vec4u,geometry:vec4u,wo:vec4f,normal:vec4f,le:vec4f,outgoing:vec4f}
@group(0) @binding(0) var<uniform> cfg:GlassFrame;
@group(0) @binding(1) var<storage,read> tiles:array<u32>;
@group(0) @binding(2) var<uniform> actual:vec4u;
@group(0) @binding(3) var<storage,read_write> records:array<Audit>;
${GLASS_RECEIVER_PIXEL_KEY_WGSL}`;
const terminalSource=structs+`
@group(0) @binding(4) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(5) var<storage,read> exact:array<GiSecondaryMaterial>;
@group(0) @binding(6) var<storage,read> pathMap:array<u32>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=actual.w||lane>=arrayLength(&pathMap){return;}
 let hit=hits[lane];let src=exact[lane];
 if hit.identity.x!=1u||!gi_hit_ray_context_valid(hit)||src.energy.w!=2.0||bitcast<u32>(src.glossy.w)!=3u{return;}
 let i=pathMap[lane];if i>=cfg.batch.y{return;}
 let p=glass_pixel(i);if any(p>=cfg.dims.xy){return;}
 let at=p.y*cfg.dims.x+p.x;
 records[at].identity=vec4u(1u,hit.identity.z,hit.identity.y,bitcast<u32>(hit.uvUnknown.w));
 records[at].geometry=hit.geometry;
 records[at].wo=vec4f(gi_hit_ray_outgoing(hit),hit.surface.x);
 records[at].normal=vec4f(gi_hit_authored_geometric_normal(hit),f32(gi_hit_authored_front(hit)));
 records[at].le=vec4f(src.emission.rgb,src.energy.w);
}`;
const outgoingSource=structs+`
@group(0) @binding(4) var<storage,read> outgoing:array<vec4f>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=actual.w||i>=arrayLength(&outgoing){return;}
 let p=glass_pixel(i);if any(p>=cfg.dims.xy){return;}
 let at=p.y*cfg.dims.x+p.x;
 if records[at].identity.x==1u{records[at].outgoing=outgoing[i];}
}`;

export async function runTransportGlassSharedAuthoredSourceGpu(){
 const fixture=await(await fetch(new URL("../fixtures/r030-authored-sky-source.json",import.meta.url))).json();
 const profile=createAuthoredDirectionalSky(fixture.profile);
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,autoExposure:false,fixedExposure:1,
  globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 const oldGlass=SolidGlassRefractionPass.prototype.encode,oldAdapter=GlassSecondaryTransport.prototype.encode,
   oldSecondary=SecondaryTransport.prototype.encode,oldMaterials=GiSceneMaterials.prototype.encode;
 let device,prevTexture,target,probe,read,outputRead,preRead,pendingRead,terminalPipe,outgoingPipe,active=null,continuation=null,captured=0,lastPreExposure=1;
 const errors=[],hookEvidence={attempts:0,actualAdapter:0,materialWaves:0,solvedChunks:0,currentPending:0,sharedFrames:0,recordSizes:[],sourceSlots:[]};
 const slots=new Set();
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});device=renderer.device;
  device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
  prevTexture=device.createTexture;device.createTexture=function(d){return prevTexture.call(this,{...d,usage:d.usage|GPUTextureUsage.COPY_SRC});};
  const pipeline=async(code,label)=>{
    const module=device.createShaderModule({label,code});const info=await module.getCompilationInfo();
    assert.equal(info.messages.filter(v=>v.type==="error").length,0,info.messages.map(v=>v.message).join("\n"));
    return device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"main"}});
  };
  [terminalPipe,outgoingPipe]=await Promise.all([pipeline(terminalSource,"actual shared Glass terminal Native source"),pipeline(outgoingSource,"actual shared Glass outgoing result")]);
  probe=device.createBuffer({size:RECORD_BYTES,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
  read=device.createBuffer({size:RECORD_BYTES,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  outputRead=device.createBuffer({size:PITCH*H,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  preRead=device.createBuffer({size:PITCH*H,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  pendingRead=device.createBuffer({size:16,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  const binding=(binding,buffer,size,offset=0)=>({binding,resource:{buffer,offset,...(size===undefined?{}:{size})}});
  const dispatch=(command,pipe,adapter,args,extra,offset=0)=>{
    const group=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[
      binding(0,adapter.params),binding(1,adapter.tiles),binding(2,args,16,offset),binding(3,probe),...extra]});
    const pass=command.gpu_encoder.beginComputePass({label:"read-only shared Glass production source audit"});
    pass.setPipeline(pipe);pass.setBindGroup(0,group);pass.dispatchWorkgroupsIndirect(args,offset);pass.end();
  };
  GlassSecondaryTransport.prototype.encode=function(input,context,...rest){
    const previous=active;active={adapter:this,input,context};hookEvidence.actualAdapter++;
    try{return oldAdapter.call(this,input,context,...rest);}finally{active=previous;}
  };
  SecondaryTransport.prototype.encode=function(command,input,scratch){
    if(!active||active.context.owner!==this||!scratch)return oldSecondary.call(this,command,input,scratch);
    const previous=continuation;
    continuation={command,input,scratch,adapter:active.adapter};
    try{
      for(const source of input.materials.lease.sources){
        if(source.authoredSky?.key===profile.key)slots.add(source.materialSlot);
      }
      const result=oldSecondary.call(this,command,input,scratch);
      if(result.encoded&&result.outgoing){
        hookEvidence.solvedChunks++;
        dispatch(command,outgoingPipe,active.adapter,input.primaryArgs,[binding(4,result.outgoing)]);
      }
      return result;
    }finally{continuation=previous;}
  };
  GiSceneMaterials.prototype.encode=function(...args){
    const value=oldMaterials.apply(this,args);
    const c=continuation;
    // The outer owner delegates to its private exact evaluator. Capture only
    // once, after the actual result reaches the production buffer.
    const [command,hits,,coverage,,count,,indirect,indirectOffset,,label,sharedPass,hitOffset,,,,,sidecar,sidecarOffset]=args;
    if(!c||this!==c.input.materials||command!==c.command||coverage||label!=="Shared secondary"||sharedPass||sidecar!==c.scratch.exactMaterials)return value;
    const parity=c.scratch.args.indexOf(indirect);
    assert.ok(parity>=0,"actual compact argument/map identity");
    assert.ok(this.secondaryRecordBytes===96||this.secondaryRecordBytes===192,"actual exact source row layout");
    if(!hookEvidence.recordSizes.includes(this.secondaryRecordBytes))hookEvidence.recordSizes.push(this.secondaryRecordBytes);
    hookEvidence.materialWaves++;
    dispatch(command,terminalPipe,c.adapter,indirect,[binding(4,hits,count*GI_SCENE_HIT_BYTES,hitOffset??0),
      binding(5,sidecar,count*this.secondaryRecordBytes,sidecarOffset??0),binding(6,c.scratch.maps[parity])],indirectOffset??0);
    return value;
  };
  SolidGlassRefractionPass.prototype.encode=function(input){
    hookEvidence.attempts++;
    if(!input.sharedTransport)return oldGlass.call(this,input);
    const cmd=input.command;cmd.clearBuffer(probe); // one actual audit reset before source solve
    const before=hookEvidence.solvedChunks;
    const ok=oldGlass.call(this,input);
    if(!ok||hookEvidence.solvedChunks===before)return ok;
    const pending=this.lastOpticalPendingEvidence;
    assert.ok(pending?.commandId===cmd.id&&pending.buffer.size>=16,"same-command actual Glass pending product");
    hookEvidence.currentPending++;hookEvidence.sharedFrames++;captured++;lastPreExposure=input.preExposure;
    cmd.gpu_encoder.copyBufferToBuffer(probe,0,read,0,read.size);
    cmd.gpu_encoder.copyBufferToBuffer(pending.buffer,0,pendingRead,0,16);
    cmd.gpu_encoder.copyTextureToBuffer({texture:input.outputHdr},{buffer:outputRead,bytesPerRow:PITCH},[W,H]);
    cmd.gpu_encoder.copyTextureToBuffer({texture:input.opaqueHdr},{buffer:preRead,bytesPerRow:PITCH},[W,H]);
    return ok;
  };
  renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.setToneMapping("neutral");
  target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);
  const black=new TextureImage();black.width=black.height=8;black.depth=1;black.data_type="float32";black.color_space=2;
  const px=new Float32Array(8*8*4);for(let i=0;i<64;i++)px[i*4+3]=1;black.source=px.buffer;scene.lights.environment=Texture.from(black);
  // Original sky-only fixture exposed the existing Sky-Only Early-Z/Glass cycle.
  // A real visible ordinary opaque receiver is present in the Classroom natural
  // production route. Place this black witness outside the glass ray footprint
  // to exercise that route without adding any illumination or changing the
  // hidden portal's accepted hits. The prior sky-only failure remains a red case.
  const witnessMat=new StandardMaterial();witnessMat.name="r030-glass-ordinary-black-witness";
  witnessMat.diffuse_color.set(0,0,0,1);witnessMat.roughness_factor=1;witnessMat.specular_factor=0;
  witnessMat.draw_side=DrawSide.Double;
  const witness=Mesh.from(plane("r030-glass-ordinary-opaque-witness",.17),witnessMat);
  witness.position.set(1.2,0,.1);scene.add(witness);
  const portal=new StandardMaterial();portal.name="r030-glass-camera-hidden-actual-source";configureAuthoredPortalMaterial(portal,profile,false);
  const back=Mesh.from(plane("r030-glass-source-back-face",1.8,true),portal);back.castShadow=false;scene.add(back);
  const g=new StandardMaterial();g.diffuse_color.set(1,1,1,1);g.draw_side=DrawSide.Double;g.roughness_factor=.02;g.metallic_factor=0;g.ior_factor=1.5;g.transmission_factor=.95;g.thickness_factor=0;g.attenuation_color.set(1,1,1,1);g.attenuation_distance=100;
  const glass=Mesh.from(plane("r030-glass-thin-source-receiver",.65),g);glass.position.set(0,0,1);scene.add(glass);
  const camera=new PerspectiveCamera({aspect:W/H,fov:55,near:.05,far:30});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
  const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});await renderer.prepare(scene);

  const deadline=performance.now()+100000;let frames=0,rows=[],pendingPixels=null,terminalRows=0;
  const hdr=(d,i)=>{const off=Math.floor(i/W)*PITCH+(i%W)*8;return [0,1,2].map(k=>decodeFloat16(d.getUint16(off+k*2,true)));};
  while(performance.now()<deadline){
   const f0=renderer.frame_count,c0=captured;
   while(renderer.frame_count===f0&&performance.now()<deadline){renderer.render(view);await new Promise(r=>setTimeout(r,4));}
   assert.ok(renderer.frame_count>f0,"frame did not submit");await device.queue.onSubmittedWorkDone();frames++;
   assert.equal(errors.length,0,errors.join(";"));
   if(captured===c0)continue;
   await Promise.all([read,outputRead,preRead,pendingRead].map(b=>b.mapAsync(GPUMapMode.READ)));
   const data=read.getMappedRange(),u=new Uint32Array(data),f=new Float32Array(data),o=new DataView(outputRead.getMappedRange()),p=new DataView(preRead.getMappedRange());
   pendingPixels=new Uint32Array(pendingRead.getMappedRange())[0];rows=[];terminalRows=0;
   for(let i=0;i<PIXELS;i++){let b=i*24;if(!u[b])continue;
    terminalRows++;
    const row={pixel:[i%W,Math.floor(i/W)],slot:u[b+1],ord:u[b+2],primitive:u[b+3],geometry:Array.from(u.slice(b+4,b+8)),
      wo:Array.from(f.slice(b+8,b+11)),distance:f[b+11],normal:Array.from(f.slice(b+12,b+15)),front:f[b+15],
      Le:Array.from(f.slice(b+16,b+19)),sourceStatus:f[b+19],outgoing:Array.from(f.slice(b+20,b+23)),outgoingStatus:f[b+23],postGlass:hdr(o,i),preGlass:hdr(p,i)};
    assert.ok(slots.has(row.slot),"actual direction source slot belongs to canonical authored source key");
    assert.equal(row.sourceStatus,2);assert.equal(row.front,0);assert.ok(row.normal[2]<-.99&&row.distance>0);
    const expected=evaluateAuthoredDirectionalSky(profile,row.wo,row.normal,row.front);
    for(let k=0;k<3;k++)assert.ok(Math.abs(row.Le[k]-expected[k])<2e-4*Math.max(1,Math.abs(expected[k])),"exact actual sampled ray Le agrees independent authored source");
    if(row.outgoingStatus===2&&Math.max(...row.outgoing)>0.1){
      for(let k=0;k<3;k++)assert.ok(Math.abs(row.postGlass[k]-row.outgoing[k]*lastPreExposure)<.002*Math.max(1,Math.abs(row.outgoing[k]*lastPreExposure)),"actual shared outgoing equals HDR after actual preExposure/half rounding");
      assert.ok(Math.max(...row.preGlass)<.05,"camera-hidden source cannot be preglass shortcut");
      rows.push(row);
    }
   }
   for(const b of [read,outputRead,preRead,pendingRead])b.unmap();
   if(rows.length>=20||captured>=8)break;
  }
  hookEvidence.sourceSlots=[...slots];
  assert.ok(rows.length>=20,"no actual completed hidden-source paths: "+JSON.stringify({frames,captured,terminalRows,pendingPixels,hookEvidence,errors}));
  const controls=[rows[0],rows[Math.floor(rows.length/2)],rows.at(-1)];
  assert.notDeepEqual(controls[0].wo,controls[2].wo);assert.notDeepEqual(controls[0].Le,controls[2].Le);
  assert.ok(hookEvidence.materialWaves>0&&hookEvidence.solvedChunks>0&&hookEvidence.currentPending>0,"real shared exact material and pending product consumed");
  return {ok:true,scope:"actual Renderer thin .95 Glass, exact same-command Native terminal source, true compact path→Glass pixel, shared outgoing→actual HDR, independent analytic Le; black world and opaque witness; partial unresolved count retained, not full Glass integral certification",frames,captured,accepted:rows.length,terminalRows,pendingPixels,lastPreExposure,hookEvidence,controls};
 }finally{
  GiSceneMaterials.prototype.encode=oldMaterials;SecondaryTransport.prototype.encode=oldSecondary;GlassSecondaryTransport.prototype.encode=oldAdapter;SolidGlassRefractionPass.prototype.encode=oldGlass;
  if(device&&prevTexture)device.createTexture=prevTexture;
  for(const b of [probe,read,outputRead,preRead,pendingRead])b?.destroy();target?.destroy();renderer.destroy();
 }
}
