/** Copy into engine/tests/oracle before registering. Real main-frame Glass
 * trace + same Native optics/Core8 source table; no fake compact records or
 * replacement glass shader. Isolates authored input, not whole glass integral. */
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
import {authoredMaterialProfileForOptics} from "../../.test-dist/gpu/GpuAuthoredMaterialProfile.js";
import {SolidGlassRefractionPass} from "../../.test-dist/render/lighting/SolidGlassRefractionPass.js";
import {solidGlassRefractionWgsl} from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";
import {decodeFloat16} from "../../.test-dist/core/Float16.js";
const W=96,H=64,PIXELS=W*H,ROW=64,RECORD_BYTES=PIXELS*ROW,PITCH=256*Math.ceil(W*8/256);
function plane(id,half,reverse=false){
  return new Geometry({sourceId:id,indices:new Uint16Array(reverse?[0,2,1,0,3,2]:[0,1,2,0,2,3]),attributes:[
    {semantic:"position",data:new Float32Array([-half,-half,0,half,-half,0,half,half,0,-half,half,0]),componentCount:3},
    {semantic:"normal",data:new Float32Array(Array.from({length:4},()=>[0,0,reverse?-1:1]).flat()),componentCount:3},
    {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
  ]});
}
const auditSource=solidGlassRefractionWgsl(true,false,false,false)+`
struct SourceAudit { identity:vec4u, ray:vec4f, normal:vec4f, Le:vec4f };
@group(3) @binding(0) var<storage,read> actual_records:array<vec4u>;
@group(3) @binding(1) var actual_tiles:texture_2d<u32>;
@group(3) @binding(2) var<storage,read> actual_count:array<u32>;
@group(3) @binding(3) var<storage,read_write> audit:array<SourceAudit>;
@compute @workgroup_size(64) fn probe(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x; if(lane/64u>=actual_count[0]||lane*GLASS_RECORD_VEC4S+4u>=arrayLength(&actual_records)){return;}
 let tile=lane/64u;let local=lane&63u;
 let packed=textureLoad(actual_tiles,vec2i(i32(tile&255u),i32(tile>>8u)),0).x;
 let pixel=vec2u(packed&0xffffu,packed>>16u)*8u+vec2u(local&7u,local>>3u);
 if(pixel.x>=${W}u||pixel.y>=${H}u){return;}
 let at=lane*GLASS_RECORD_VEC4S; let rec=actual_records[at];
 if(rec.y!=GLASS_WORLD){return;}
 let hit=glass_decode_world_record(actual_records[at+3u],shi_core_cfg.counts.x,arrayLength(&shi_cwbvh8_tris));
 if(!hit.valid){return;}
 let slot=shi_inst_mat_slot(hit.ord);
 let base=glass_authored_profile_base(slot);
 if(base==0xffffffffu){return;}
 let wo=-glass_oct_decode(unpack2x16snorm(rec.w));
 let n=glass_decode_tri_normals(hit).worldGeomNormal;
 let front=select(0.0,1.0,dot(wo,n)>0.0);
 let le=ee_authored_sky_le(&shi_core_meta,base,wo,n,front);
 audit[pixel.y*${W}u+pixel.x]=SourceAudit(vec4u(1u,slot,hit.ord,hit.triIdx),vec4f(wo,hit.hitT),vec4f(n,front),vec4f(le,f32(shi_core_cfg.offsets2.w)));
}`;
export async function runR030GlassAuthoredSourceGpu(){
 const fixture=await(await fetch(new URL("../fixtures/r030-authored-sky-source.json",import.meta.url))).json();
 const profile=createAuthoredDirectionalSky(fixture.profile);
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,autoExposure:false,fixedExposure:1,
  globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 const prevEncode=SolidGlassRefractionPass.prototype.encode;let device,prevTexture,target,probe,read,outputRead,preRead,pipe,captured=0,profileBytes=0,telemetry;
 const errors=[];
 const hookEvidence={attempts:0,encoded:0,profileReady:0,queryReady:0,coreGroup:0};
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});device=renderer.device;
  device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
  prevTexture=device.createTexture;device.createTexture=function(d){return prevTexture.call(this,{...d,usage:d.usage|GPUTextureUsage.COPY_SRC});};
  const module=device.createShaderModule({label:"Glass production authored source decode audit",code:auditSource});
  const info=await module.getCompilationInfo();
  assert.equal(info.messages.filter(v=>v.type==="error").length,0,info.messages.map(v=>v.message).join("\n"));
  pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"probe"}});
  probe=device.createBuffer({size:RECORD_BYTES,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
  read=device.createBuffer({size:RECORD_BYTES,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  outputRead=device.createBuffer({size:PITCH*H,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  preRead=device.createBuffer({size:PITCH*H,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  const empty0=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[]});
  const empty2=device.createBindGroup({layout:pipe.getBindGroupLayout(2),entries:[]});
  SolidGlassRefractionPass.prototype.encode=function(input){
   hookEvidence.attempts++;
   const ok=prevEncode.call(this,input);
   if(ok)hookEvidence.encoded++;
   const table=authoredMaterialProfileForOptics(input.shadowOpticsBuffer);
   if(table!==null)hookEvidence.profileReady++;
   if(input.shadowQuery)hookEvidence.queryReady++;
   if(!ok||table===null||!input.shadowQuery||!this.traceRecordsBuf||!this.activeTilesTex||!this.indirectArgsBuf)return ok;
   profileBytes=table.size;telemetry=this.lastAlphaContinuationTelemetry;
   const group=input.shadowQuery.encodeInlineCore8ShadeGroup(input.command,pipe.getBindGroupLayout(1),{optics:input.shadowOpticsBuffer,smoothNormals:true});
   assert.ok(group,"same command actual Core8 source arena");hookEvidence.coreGroup++;
   const group3=device.createBindGroup({layout:pipe.getBindGroupLayout(3),entries:[
    {binding:0,resource:{buffer:this.traceRecordsBuf}},{binding:1,resource:this.activeTilesTex.createView()},
    {binding:2,resource:{buffer:this.indirectArgsBuf}},{binding:3,resource:{buffer:probe}}]});
   const enc=input.command.gpu_encoder;
   enc.clearBuffer(probe);
   const pass=enc.beginComputePass({label:"audit actual main-frame accepted glass rays"});
   pass.setPipeline(pipe);pass.setBindGroup(0,empty0);pass.setBindGroup(1,group);pass.setBindGroup(2,empty2);pass.setBindGroup(3,group3);pass.dispatchWorkgroupsIndirect(this.indirectArgsBuf,0);pass.end();
   enc.copyBufferToBuffer(probe,0,read,0,read.size);
   enc.copyTextureToBuffer({texture:input.outputHdr},{buffer:outputRead,bytesPerRow:PITCH},[W,H]);
   enc.copyTextureToBuffer({texture:input.preFogOpaqueHdr??input.opaqueHdr},{buffer:preRead,bytesPerRow:PITCH},[W,H]);
   captured++;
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
  const g=new StandardMaterial();g.diffuse_color.set(1,1,1,1);g.draw_side=DrawSide.Double;g.roughness_factor=.02;g.metallic_factor=0;g.ior=1.5;g.transmission_factor=.95;g.thickness_factor=0;g.attenuation_color.set(1,1,1,1);g.attenuation_distance=100;
  const glass=Mesh.from(plane("r030-glass-thin-source-receiver",.65),g);glass.position.set(0,0,1);scene.add(glass);
  const camera=new PerspectiveCamera({aspect:W/H,fov:55,near:.05,far:30});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
  const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});await renderer.prepare(scene);
  const deadline=performance.now()+100000;let frames=0,rows=[];
  const hdr=(d,i)=>{const off=Math.floor(i/W)*PITCH+(i%W)*8;return [0,1,2].map(k=>decodeFloat16(d.getUint16(off+k*2,true)));};
  while(performance.now()<deadline){
   const f0=renderer.frame_count,c0=captured;
   while(renderer.frame_count===f0&&performance.now()<deadline){renderer.render(view);await new Promise(r=>setTimeout(r,4));}
   assert.ok(renderer.frame_count>f0,"frame did not submit");await device.queue.onSubmittedWorkDone();frames++;
   assert.equal(errors.length,0,errors.join(";"));
   if(captured===c0)continue;
   await Promise.all([read,outputRead,preRead].map(b=>b.mapAsync(GPUMapMode.READ)));
   const data=read.getMappedRange(),u=new Uint32Array(data),f=new Float32Array(data),o=new DataView(outputRead.getMappedRange()),p=new DataView(preRead.getMappedRange());
   rows=[];
   for(let i=0;i<PIXELS;i++){let b=i*16;if(!u[b])continue;rows.push({pixel:[i%W,Math.floor(i/W)],slot:u[b+1],ord:u[b+2],tri:u[b+3],wo:Array.from(f.slice(b+4,b+7)),distance:f[b+7],normal:Array.from(f.slice(b+8,b+11)),front:f[b+11],Le:Array.from(f.slice(b+12,b+15)),profileCount:f[b+15],postGlass:hdr(o,i),preGlass:hdr(p,i)});}
   for(const b of [read,outputRead,preRead])b.unmap();
   if(rows.length>=20)break;
  }
  assert.ok(rows.length>=20,"no real accepted hidden authored glass hits: "+JSON.stringify({frames,captured,profileBytes,telemetry,hookEvidence,errors}));
  const controls=[rows[0],rows[Math.floor(rows.length/2)],rows.at(-1)];
  for(const r of controls){assert.equal(r.front,0);assert.ok(r.profileCount>0&&r.distance>0);assert.ok(r.normal[2]<-.99);
    const expected=evaluateAuthoredDirectionalSky(profile,r.wo,r.normal,r.front);
    for(let k=0;k<3;k++)assert.ok(Math.abs(r.Le[k]-expected[k])<2e-4*Math.max(1,Math.abs(expected[k])),"same true decoded ray/native source Le");
    assert.ok(Math.max(...r.postGlass)>0.1,"actual glass composited source RGB");
    assert.ok(Math.max(...r.preGlass)<.05,"camera-hidden source cannot be a preglass/direct camera shortcut");}
  assert.notDeepEqual(controls[0].wo,controls[2].wo);assert.notDeepEqual(controls[0].Le,controls[2].Le);
  assert.ok(hookEvidence.coreGroup>0&&hookEvidence.profileReady>0&&profileBytes>0,"actual Native source profile + same-command Core8 group must be captured");
  return {ok:true,scope:"actual Renderer, visible ordinary opaque black witness (natural full-surface route), real thin .95 glass, real Native hidden source, actual Core8 accepted compact trace+decoded direction/profile, actual pre/post Glass HDR. Does not sign full Glass integral or prior sky-only cycle.",frames,captured,accepted:rows.length,profileBytes,telemetry,hookEvidence,controls};
 }finally{SolidGlassRefractionPass.prototype.encode=prevEncode;if(device&&prevTexture)device.createTexture=prevTexture;for(const b of [probe,read,outputRead,preRead])b?.destroy();target?.destroy();renderer.destroy();}
}
