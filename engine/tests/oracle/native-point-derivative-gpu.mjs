import assert from "node:assert/strict";
import {GraphicsContext} from "../../.test-dist/gpu/GraphicsContext.js";
import {GPUCommandContext} from "../../.test-dist/framegraph/GPUCommandContext.js";
import {TextureResidency} from "../../.test-dist/gpu/TextureResidency.js";
import {createNativeMaterialBindings} from "../../.test-dist/gpu/NativeMaterialBindings.js";
import {lowerNativeMaterial} from "../../.test-dist/shaders/native/native_material.js";
import {AppearanceGraphBuilder,snapshotAppearanceTexture} from "../../.test-dist/material/AppearanceGraph.js";
import {compileCanonicalMaterial} from "../../.test-dist/material/CanonicalMaterial.js";
import {configureAuthoredIndependentClosure} from "../../.test-dist/material/InternalAuthoredSourceGraph.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {Texture} from "../../.test-dist/texture/Texture.js";
import {fixtureImageSource,fixtureImageBatch,evaluationImageKernels} from "./texture-fixture.mjs";

export async function runNativePointDerivativeGpu(device){
 const graphics=new GraphicsContext(device,undefined,{},undefined,undefined,await evaluationImageKernels());
 const residency=new TextureResidency(graphics,{promoteSmallVirtualTextures:false}),owned=[];
 let image=null;
 try{
  await residency.prepare();
  const mips=[4,2,1].map(ext=>{const rgba=new Uint8Array(ext*ext*4);for(let y=0;y<ext;y++)for(let x=0;x<ext;x++)rgba.set([17+x*x*12+y*19+x*y*7,30+x*20,70+y*30,255],(y*ext+x)*4);return {width:ext,height:ext,rgba};});
  image=await fixtureImageSource("data-rgb",mips);
  const texture=Texture.fromImageSource(image.source),material=new StandardMaterial(),g=new AppearanceGraphBuilder();
  material.texture_orm=texture;
  const uv=g.input("uv0",2,"surface",undefined,"uv0"),sample=g.texture(snapshotAppearanceTexture(texture,"linear-rgb"),uv);
  g.output("_eeClosureDiffuse",g.constant([.4,.3,.2]));g.output("_eeClosureGlossy",g.constant([.12,.1,.08]));g.output("_eeClosureRoughness",g.constant(.3));g.output("_eeClosureDistribution",g.constant(2));
  g.output("_eeClosureDiffuseHeight",g.swizzle(sample,[0]));g.output("_eeClosureDiffuseStrength",g.constant(1));g.output("_eeClosureDiffuseDistance",g.constant(.1));
  configureAuthoredIndependentClosure(material,g.build());
  const graph=compileCanonicalMaterial(material).appearance,program=lowerNativeMaterial(graph,true);
  assert.equal(program.pointHeight,true);assert.ok(program.pointHeightSamples.length>0);
  const index=program.pointHeightSamples[0];
  const publication=GPUCommandContext.create(graphics,"Renderer/GpuRenderWorld/residency-transaction");
  const stage=residency.stage([material],publication);
  try{await residency.uploadImages(stage.materials,publication,record=>fixtureImageBatch(graphics,record));publication.finish();await publication.gpuDone;}finally{if(!publication.closed)publication.abort();}
  const bindings=createNativeMaterialBindings({graph,program,bindingSet:stage.bindings.bindingSets.find(e=>e.id===stage.materialBindingSetIds.get(material)),textureRoutingRefs:stage.materialTextureRoutingRefs.get(material),textureMipRanges:stage.textureMipRanges,texturePublications:stage.surfacePublications,obtainSampler:d=>device.createSampler(d),group:1});
  const code=`
@group(0) @binding(0) var<storage,read> constants:array<f32>;
@group(0) @binding(1) var<storage,read_write> out:array<vec4f>;
fn native_material_constant(base:u32,slot:u32)->f32{return constants[base+slot];}
${bindings.program.source}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u){
 var uv=vec2f(.45,.525);var t=vec2f(.2,-.1);var b=vec2f(-.05,.3);
 if id.x<4u{uv=(vec2f(vec2u(1u+(id.x&1u),1u+(id.x>>1u)))+.5)/4.0;t=vec2f(0);b=vec2f(0);}
 let s=native_material_sample_point_${index}(0u,uv,t,b);
 out[id.x*4u]=s.value;out[id.x*4u+1u]=s.dx;out[id.x*4u+2u]=s.dy;out[id.x*4u+3u]=vec4f(f32(s.valid),0,0,0);
}`;
  const module=device.createShaderModule({code});const info=await module.getCompilationInfo();assert.deepEqual(info.messages.filter(m=>m.type==="error").map(m=>m.message),[]);
  const g0=device.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage"}},{binding:1,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}}]});
  const g1=device.createBindGroupLayout({entries:bindings.layoutEntries});
  const pipeline=await device.createComputePipelineAsync({layout:device.createPipelineLayout({bindGroupLayouts:[g0,g1]}),compute:{module,entryPoint:"main"}});
  const make=(size,usage)=>{const b=device.createBuffer({size,usage});owned.push(b);return b;};
  const constants=make(bindings.program.constants.length*4,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST),out=make(320,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC),read=make(320,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(constants,0,Float32Array.from(bindings.program.constants));
  const group0=device.createBindGroup({layout:g0,entries:[{binding:0,resource:{buffer:constants}},{binding:1,resource:{buffer:out}}]}),group1=device.createBindGroup({layout:g1,entries:bindings.entries});
  const command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
  try{const pass=command.gpu_encoder.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,group0);pass.setBindGroup(1,group1);pass.dispatchWorkgroups(5);pass.end();command.copyBufferToBuffer(out,0,read,0,320);command.finish();await command.gpuDone;}finally{if(!command.closed)command.abort();}
  await read.mapAsync(GPUMapMode.READ);const f=new Float32Array(read.getMappedRange().slice(0));read.unmap();
  const a=f[0],b=f[16],c=f[32],d=f[48],fx=.3,fy=.6;
  const mix=(x,y,t)=>x*(1-t)+y*t;const value=mix(mix(a,b,fx),mix(c,d,fx),fy),gx=4*mix(b-a,d-c,fy),gy=4*mix(c-a,d-b,fx);
  assert.ok(Math.abs(gx)+Math.abs(gy)>.01);
  assert.equal(f[76],1);
  for(const [got,expected] of [[f[64],value],[f[68],gx*.2-gy*.1],[f[72],-gx*.05+gy*.3]])assert.ok(Math.abs(got-expected)<2e-5,`actual point derivative ${got} expected ${expected}`);
  return {status:"PASS",scope:"actual Native bound mip0 texture, independent CPU bilinear derivative from four real decoded source texels",sourceTexels:[a,b,c,d],value:f[64],dx:f[68],dy:f[72]};
 }finally{await device.queue.onSubmittedWorkDone();for(const b of owned)b.destroy();residency.destroy();image?.source.close();image?.preparation.dispose();graphics.destroy();}
}

