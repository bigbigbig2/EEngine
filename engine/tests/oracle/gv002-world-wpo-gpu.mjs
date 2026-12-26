import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE, packGpuInstanceRecord, packGpuWindParams } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { FoliageWindInput } from "../../.test-dist/render/foliage/WindState.js";
import {
  createDefaultWebGeometryCookerModule, encodeWebCanonicalGeometryV1, encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION, WEB_GEOMETRY_ATTRIBUTE_UV0, WEB_GEOMETRY_ATTRIBUTE_COLOR,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS, WEB_GEOMETRY_MESHLET_OPAQUE
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { giMissingLeafFeedbackWgsl } from "../../.test-dist/shaders/gi/gi_missing_leaf_feedback.js";
import { foliageWindConsumerWgsl } from "../../.test-dist/shaders/foliage/foliage_wind.js";
import {
  GI_CWBVH8_SHADOW_RAY_BYTES, GI_CWBVH8_SHADOW_HIT_BYTES, GI_CWBVH8_SHADOW_UNKNOWN,
  GI_CWBVH8_SHADOW_OCCLUDED, giCwbvh8RefractTraceInlineWgsl,
  giCwbvh8RefractTraceCore8InlineWgsl, giCwbvh8ShadowInlineWgsl
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";

// One actual cooked, native-colored triangle. Gust=0 => uniform half-exact
// wind (3.5,0), independent of noise/time/pivot. Distinct authored Col weights
// 0, 1, 128/255 make the physical triangle non-rigid. Compare actual world
// cached/uncached and shadow/refraction consumers to an independent analytic
// cantilever and ray oracle, not to another traversal implementation.
const points=[[0,0,0],[0,2,0],[0,2,2]];
const colors=[[0,0,0,1],[1,0,0,1],[128/255,0,0,1]];
const uvs=[[0,0],[1,0],[0,1]];
const offsets=[[0,0,0],[70,0,0],[0,0,8]];
const add=(a,b)=>a.map((x,i)=>x+b[i]);
const sub=(a,b)=>a.map((x,i)=>x-b[i]);
const mul=(a,k)=>a.map(x=>x*k);
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const WPO_FLAGS=GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.CastsShadow|GPU_INSTANCE_FLAGS.DoubleSided|GPU_INSTANCE_FLAGS.WindAnimated;
const STATIC_FLAGS=WPO_FLAGS&~GPU_INSTANCE_FLAGS.WindAnimated;
const windBits=packGpuWindParams(1,0,true);
function triangle(ordinal,active,sign=1){
  return points.map((p,i)=>{
    if(!active||ordinal===2||p[1]===0)return add(p,offsets[ordinal]);
    const bend=3.5*colors[i][0],h=p[1],den=Math.hypot(h,bend);
    return add([sign*h*bend/den,h*h/den,p[2]],offsets[ordinal]);
  });
}
function cpuHit(ray,tris){
  let best=null;
  for (let ordinal=0;ordinal<tris.length;ordinal++){
    const [a,b,c]=tris[ordinal], e1=sub(b,a), e2=sub(c,a), p=cross(ray.direction,e2);
    const det=dot(e1,p); if(Math.abs(det)<1e-10)continue;
    const v=sub(ray.origin,a),u=dot(v,p)/det,q=cross(v,e1),w=dot(ray.direction,q)/det;
    const t=dot(e2,q)/det;
    if(u<0||w<0||u+w>1||t<ray.near||t>ray.far||best&&t>=best.t)continue;
    best={ordinal,t,u,v:w,front:dot(cross(e1,e2),ray.direction)<0};
  }
  return best;
}
function raysFor(tris){
  const rays=[];
  for(let i=0;i<tris.length;i++){
    const [a,b,c]=tris[i],target=add(add(mul(a,.2),mul(b,.5)),mul(c,.3));
    rays.push({name:`ordinal${i}-front`,origin:add(target,[5,0,0]),direction:[-1,0,0],near:.01,far:8});
    rays.push({name:`ordinal${i}-back`,origin:add(target,[-5,0,0]),direction:[1,0,0],near:.01,far:8});
    if(i!==2)rays.push({name:`ordinal${i}-outside-rest-bounds`,origin:add(target,[0,5,0]),direction:[0,-1,0],near:.01,far:8});
  }
  rays.push({name:"clear",origin:[3,4,4],direction:[-1,0,0],near:.01,far:8});
  return rays;
}
function encodeCanonical(){
  const verts=new Float32Array(points.length*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  points.forEach((p,i)=>{
    const base=i*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    verts.set(p,base);verts.set(uvs[i],base+10);verts.set(colors[i],base+14);
  });
  return encodeWebCanonicalGeometryV1([{
    materialId:11,vertices:verts,indices:Uint32Array.of(0,1,2),generateNormals:true,
    meshletFlags:WEB_GEOMETRY_MESHLET_OPAQUE,
    attributeMask:WEB_GEOMETRY_ATTRIBUTE_POSITION|WEB_GEOMETRY_ATTRIBUTE_UV0|WEB_GEOMETRY_ATTRIBUTE_COLOR
  }]);
}
function affine(offset){
  return Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,...offset,1);
}

export async function runGv002WorldWpoGpu(device){
  const graphics=new GraphicsContext(device);
  const products=new GeometryProductMultiRuntimeV1(device,{
    metadataBytes:4*1024*1024,residency:{configuredCapacityBytes:16*1024*1024}
  });
  const buffers=[],queries=[],textures=[];
  let lease;
  const rw=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  const make=(label,size,usage,data)=>{
    const b=device.createBuffer({label,size:Math.max(16,size),usage});buffers.push(b);
    if(data)device.queue.writeBuffer(b,0,data);
    return b;
  };
  const pipeline=(code,layout="auto")=>device.createComputePipelineAsync({layout,compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
  const bind=(p,i,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries});
  const buf=(binding,buffer)=>({binding,resource:{buffer}});
  const dispatch=(cmd,p,g0,g1,n)=>{
    const pass=cmd.gpu_encoder.beginComputePass();pass.setPipeline(p);pass.setBindGroup(0,g0);
    if(g1)pass.setBindGroup(1,g1);pass.dispatchWorkgroups(Math.ceil(n/64));pass.end();
  };
  const copyRead=(cmd,b,size)=>{
    const r=make("GV002 read",size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
    cmd.copyBufferToBuffer(b,0,r,0,size);return r;
  };
  const read=async b=>{await b.mapAsync(GPUMapMode.READ);const bytes=b.getMappedRange().slice(0);b.unmap();return bytes;};
  const approx=(value,expected,label,tol=3e-4)=>assert.ok(Number.isFinite(value)&&Math.abs(value-expected)<=tol,`${label}: ${value} vs ${expected}`);
  try{
    const cooker=await createDefaultWebGeometryCookerModule();
    const cooked=await cookWasmGeometryProductRevisionV1(cooker,encodeCanonical(),encodeWebGeometryCookRecipeV1(),{
      producerId:"gv002-actual-world-wpo",producerVersion:"1",revision:1,sourceIdentityKind:"content-sha256",
      sourceIdentityHash:new Uint8Array(32).fill(0x72),maxDecodedProductBytes:8*1024*1024
    });
    const loaded=await products.load({descriptor:cooked.product,readPage:cooked.readPage.bind(cooked),release:cooked.release.bind(cooked)});
    lease=loaded.residency.retainQueryGeometry(undefined,4*1024*1024);
    const packed=new Uint8Array(offsets.length*GPU_INSTANCE_RECORD_STRIDE);
    const flags=Uint32Array.of(WPO_FLAGS,WPO_FLAGS,STATIC_FLAGS);
    const geometryKeys=new Uint32Array(offsets.length*3);
    offsets.forEach((offset,ordinal)=>{
      const matrix=affine(offset);
      packed.set(packGpuInstanceRecord({
        geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,
        instanceLifetimeGeneration:ordinal+1,materialHandle:11,flags:flags[ordinal],
        debugId:ordinal+1,boundsSphere:[0,1,1,Math.SQRT2],boundsMin:[0,0,0],boundsMax:[0,2,2],
        currentObjectToWorld:matrix,previousObjectToWorld:matrix,windParams:ordinal===2?0:windBits
      }),ordinal*GPU_INSTANCE_RECORD_STRIDE);
      geometryKeys.set([lease.productTableSlot,lease.productGeneration,lease.assetReferenceBegin],ordinal*3);
    });
    const source={sourceSnapshot:make("GV002 source",packed.byteLength,rw,packed),count:3,
      records:make("GV002 affines",3*128,rw),bounds:make("GV002 bounds",3*32,rw),geometryKeys,instanceFlags:flags,
      physicalSlots:Uint32Array.of(0,1,2)};
    const lineage=make("GV002 lineage",48,rw,Uint32Array.of(1,1,0,1,1,2,0,1,1,3,0,1));
    const transforms=await pipeline(geometryQueryTransformsWgsl());
    const transformGroup=bind(transforms,0,[buf(0,source.sourceSnapshot),buf(1,lineage),buf(2,source.records),buf(3,source.bounds)]);
    for(const cached of [true,false]){
      queries.push(await GiSceneQuery.create(device,source,[lease],8*1024*1024,undefined,undefined,cached,true,undefined,"GV002",true));
    }
    const cached=queries[0];
    assert.ok(cached.hasWindGeometry&&queries[1].hasWindGeometry,"real WPO asset membership must be selected");
    assert.ok(cached.shadowInlineReady,"tiny source must admit real cached query");
    await cached.prepareShadow();
    const field=graphics.windFieldForScene(source);
    await field.preparePipelines();
    const wind=new FoliageWindInput();
    // Production legacy and Core8 bind groups intentionally retain the full
    // layout (e.g. optical/OMM buffers even if this fixture only emits opaque
    // rays). An auto layout may eliminate statically unused declarations and
    // is not the actual production binding contract.
    const visibility=GPUShaderStage.COMPUTE;
    const ro=binding=>({binding,visibility,buffer:{type:"read-only-storage"}});
    const uniform=binding=>({binding,visibility,buffer:{type:"uniform"}});
    const tex=binding=>({binding,visibility,texture:{sampleType:"float"}});
    const sampler=binding=>({binding,visibility,sampler:{type:"filtering"}});
    const queryG0=device.createBindGroupLayout({entries:[ro(0),{binding:1,visibility,buffer:{type:"storage"}}]});
    const legacyG1=device.createBindGroupLayout({entries:[
      ...Array.from({length:9},(_,i)=>ro(i)),uniform(9),ro(10),uniform(11),uniform(12),tex(13),sampler(14)
    ]});
    const coreG1=device.createBindGroupLayout({entries:[ro(0),ro(1),ro(2),ro(3),uniform(4),uniform(11),tex(12),sampler(13)]});
    const legacyLayout=device.createPipelineLayout({bindGroupLayouts:[queryG0,legacyG1]});
    const coreLayout=device.createPipelineLayout({bindGroupLayouts:[queryG0,coreG1]});
    const inline=await pipeline(giMissingLeafFeedbackWgsl(`
${giCwbvh8RefractTraceInlineWgsl(64,1,true,8,{needGeoAttrs:true,allowAnyHit:false,withWpo:true})}
@group(0) @binding(0) var<storage,read> rays:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> hits:array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if id.x>=arrayLength(&hits){return;}
 let ro=rays[id.x*2u];let rd=rays[id.x*2u+1u];
 let h=rfr_trace_ray(ro.xyz,rd.xyz,ro.w,rd.w,7u,0xffffffffu,false,false,false,lid);
 hits[id.x]=vec4f(f32(h.hit),f32(h.escaped),h.hitT,f32(h.ordinal));
}`,false),legacyLayout);
    const core=await pipeline(giMissingLeafFeedbackWgsl(`
${giCwbvh8RefractTraceCore8InlineWgsl(64,1,undefined,false,true)}
@group(0) @binding(0) var<storage,read> rays:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> hits:array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if id.x>=arrayLength(&hits){return;}
 let ro=rays[id.x*2u];let rd=rays[id.x*2u+1u];
 let h=rfr_trace_ray(ro.xyz,rd.xyz,ro.w,rd.w,7u,0xffffffffu,false,false,false,lid);
 hits[id.x]=vec4f(f32(h.hit),f32(h.escaped),h.hitT,f32(h.ordinal));
}`,false),coreLayout);
    const shadowInline=await pipeline(giMissingLeafFeedbackWgsl(`
${giCwbvh8ShadowInlineWgsl(false,64,1,true,true,false,false,false,undefined,false,false,true)}
@group(0) @binding(0) var<storage,read> rays:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> hits:array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if id.x>=arrayLength(&hits){return;}
 let ro=rays[id.x*2u];let rd=rays[id.x*2u+1u];
 hits[id.x]=sh_trace_shadow_ray(ro.xyz,rd.xyz,ro.w,rd.w,7u,lid);
}`,false),legacyLayout);
    // Vertex-kernel witness: actual shared Native raster deformation function,
    // same authored source vertex/Col and actual published wind. This verifies
    // Native input math; it is not a full camera raster pass.
    const vertexPipe=await pipeline(`
${foliageWindConsumerWgsl(0,0,1,2)}
@group(0) @binding(3) var<storage,read_write> output:array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=9u{return;}
 let instance=id.x/3u;let v=id.x%3u;
 let p=array<vec3f,3>(vec3f(0.0),vec3f(0.0,2.0,0.0),vec3f(0.0,2.0,2.0))[v];
 let col=array<vec4f,3>(vec4f(0.0,0.0,0.0,1.0),vec4f(1.0,0.0,0.0,1.0),vec4f(128.0/255.0,0.0,0.0,1.0))[v];
 let pivot=array<vec3f,3>(vec3f(0.0),vec3f(70.0,0.0,0.0),vec3f(0.0,0.0,8.0))[instance];
 var pos=p+pivot;
 if instance!=2u{pos+=foliage_wind_displace(p,vec3f(1.0,0.0,0.0),pos,pivot,vec3f(0.0),vec3f(0.0,2.0,2.0),true,col,${windBits}u,false);}
 output[id.x]=vec4f(pos,1.0);
}`);
    // Real low-level GPU depth raster of the same authored triangle with
    // the Native shared vertex kernel. Sample interior pixels and issue the
    // identical orthographic world rays to production query APIs. This
    // avoids confusing a synthetic vertex readback with a raster witness;
    // production Native camera graph remains the companion foliage oracle.
    const primaryDepth=device.createTexture({size:[64,64],format:"depth32float",
      usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC,label:"GV002 same-source primary raster depth"});
    textures.push(primaryDepth);
    const rasterModule=device.createShaderModule({code:`
${foliageWindConsumerWgsl(0,0,1,2)}
@vertex fn vs(@builtin(vertex_index) v:u32)->@builtin(position) vec4f{
 let p=array<vec3f,3>(vec3f(0.0),vec3f(0.0,2.0,0.0),vec3f(0.0,2.0,2.0))[v];
 let col=array<vec4f,3>(vec4f(0.0,0.0,0.0,1.0),vec4f(1.0,0.0,0.0,1.0),vec4f(128.0/255.0,0.0,0.0,1.0))[v];
 let pos=p+foliage_wind_displace(p,vec3f(1.0,0.0,0.0),p,vec3f(0.0),vec3f(0.0),vec3f(0.0,2.0,2.0),true,col,${windBits}u,false);
 return vec4f(pos.z-1.0,pos.y-1.0,(5.0-pos.x)/8.0,1.0);
}
`});
    const rasterPipe=await device.createRenderPipelineAsync({layout:"auto",vertex:{module:rasterModule,entryPoint:"vs"},
      primitive:{topology:"triangle-list",cullMode:"none"},depthStencil:{format:"depth32float",depthWriteEnabled:true,depthCompare:"less"}});
    const evidence=[];
    for(const phase of ["rest","positive","reverse","stop"]){
      const active=phase==="positive"||phase==="reverse";
      wind.configure({direction:[phase==="reverse"?-1:1,0],speed:active?10:0,gust:0,timeSeconds:evidence.length,
        trunkStiffness:1,maxDisplacement:8});
      const expected=offsets.map((_,i)=>triangle(i,active,phase==="reverse"?-1:1));
      const rayCases=raysFor(expected);
      let rasterHits=0,rasterMisses=0;
      for(let y=4;y<60;y+=5)for(let x=4;x<60;x+=5){
        const sample={name:`primary-depth-${x}-${y}`,origin:[5,2*(1-(y+.5)/64),2*(x+.5)/64],
          direction:[-1,0,0],near:.01,far:8,rasterPixel:y*64+x};
        const hit=cpuHit(sample,expected);
        if(hit&&hit.ordinal===0&&Math.min(hit.u,hit.v,1-hit.u-hit.v)>.1&&rasterHits<6){
          rayCases.push(sample);rasterHits++;
        }else if(!hit&&sample.origin[1]>1.8&&sample.origin[2]>1.8&&rasterMisses<2){
          rayCases.push(sample);rasterMisses++;
        }
      }
      assert.ok(rasterHits>=3,"actual same-source raster interior proof needs at least three independent pixels");
      const ref=rayCases.map(r=>cpuHit(r,expected));
      if(active)assert.ok(rayCases.some((r,i)=>r.name.includes("outside-rest-bounds")&&ref[i]&&!cpuHit(r,offsets.map((_,k)=>triangle(k,false)))),"WPO must produce an actual hit outside the rest bounds");
      const n=rayCases.length,gs=new ArrayBuffer(n*GI_SCENE_RAY_BYTES),gf=new Float32Array(gs),gu=new Uint32Array(gs);
      const shadowData=new ArrayBuffer(n*GI_CWBVH8_SHADOW_RAY_BYTES),sf=new Float32Array(shadowData),su=new Uint32Array(shadowData);
      const inlineData=new Float32Array(n*8);
      rayCases.forEach((r,i)=>{
        const ray=[...r.origin,r.near,...r.direction,r.far];
        gf.set(ray,i*GI_SCENE_RAY_BYTES/4);gu[i*GI_SCENE_RAY_BYTES/4+9]=1;
        sf.set([...ray,0,1,0,0],i*16);su.set([7,0,0,0],i*16+12);
        inlineData.set(ray,i*8);
      });
      const gRays=make("GV002 world rays",gs.byteLength,rw,gs),sRays=make("GV002 shadow rays",shadowData.byteLength,rw,shadowData),
        iRays=make("GV002 inline rays",inlineData.byteLength,rw,inlineData);
      const vertexOut=make("GV002 primary wind vertex witness",9*16,rw);
      const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      let reads,windGeneration;
      try{
        const snap=wind.snapshot();
        field.encode(cmd,snap,source);
        const pub=field.publicationFor(cmd);
        assert.ok(pub,"actual wind publication");
        windGeneration=pub.plan.nextState.generation;
        const w=pub.bindings;
        const pass=cmd.gpu_encoder.beginComputePass();pass.setPipeline(transforms);pass.setBindGroup(0,transformGroup);pass.dispatchWorkgroups(1);pass.end();
        dispatch(cmd,vertexPipe,bind(vertexPipe,0,[buf(0,w.uniformBuffer),{binding:1,resource:w.textureView},{binding:2,resource:w.sampler},buf(3,vertexOut)]),null,9);
        const raster=cmd.gpu_encoder.beginRenderPass({colorAttachments:[],depthStencilAttachment:{
          view:primaryDepth.createView(),depthClearValue:1,depthLoadOp:"clear",depthStoreOp:"store"}});
        raster.setPipeline(rasterPipe);
        raster.setBindGroup(0,bind(rasterPipe,0,[buf(0,w.uniformBuffer),{binding:1,resource:w.textureView},{binding:2,resource:w.sampler}]));
        raster.draw(3);raster.end();
        const rasterRead=make("GV002 primary depth read",64*64*4,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
        cmd.gpu_encoder.copyTextureToBuffer({texture:primaryDepth,aspect:"depth-only"},{buffer:rasterRead,bytesPerRow:256,rowsPerImage:64},[64,64,1]);
        const result=[];
        for(const q of queries){
          q.registerWind(cmd,field,snap);
          const out=make("GV002 world hit",n*GI_SCENE_HIT_BYTES,rw);
          q.encode(cmd,gRays,out,n);
          result.push(copyRead(cmd,out,n*GI_SCENE_HIT_BYTES));
        }
        const sOut=make("GV002 standalone shadow",n*GI_CWBVH8_SHADOW_HIT_BYTES,rw);
        cached.encodeShadow(cmd,sRays,sOut,n,{mode:"opaque-omm"});
        for(const [p,isCore] of [[inline,false],[core,true],[shadowInline,false]]){
          const out=make("GV002 actual inline hit",n*16,rw);
          const g1=isCore?cached.encodeInlineCore8ShadowGroup(cmd,p.getBindGroupLayout(1)):cached.encodeInlineShadowGroup(cmd,p.getBindGroupLayout(1));
          assert.ok(g1,"actual WPO query group admitted");
          dispatch(cmd,p,bind(p,0,[buf(0,iRays),buf(1,out)]),g1,n);
          result.push(copyRead(cmd,out,n*16));
        }
        reads={result,shadow:copyRead(cmd,sOut,n*GI_CWBVH8_SHADOW_HIT_BYTES),vertices:copyRead(cmd,vertexOut,9*16),raster:rasterRead};
        cmd.finish();await cmd.gpuDone;
      }finally{if(!cmd.closed)cmd.abort();}
      const raw=await Promise.all(reads.result.map(read)),sv=await read(reads.shadow),v=new Float32Array(await read(reads.vertices));
      expected.flat().forEach((p,i)=>p.forEach((x,k)=>approx(v[i*4+k],x,`${phase} vertex ${i}/${k}`)));
      const rasterDepth=new Float32Array(await read(reads.raster));
      rayCases.forEach((ray,i)=>{if(ray.rasterPixel===undefined)return;
        const depth=rasterDepth[ray.rasterPixel];
        approx(depth,ref[i]?ref[i].t/8:1,`${phase} actual GPU raster ${ray.name}`,5e-5);
      });
      for(let route=0;route<2;route++){
        const u=new Uint32Array(raw[route]),f=new Float32Array(raw[route]);
        ref.forEach((r,i)=>{
          const a=i*GI_SCENE_HIT_BYTES/4;assert.equal(u[a],r?1:0,`${phase} world${route} ${rayCases[i].name}`);
          if(r){
            assert.equal(u[a+1],r.ordinal);assert.equal(u[a+6],0);
            approx(f[a+8],r.t,`${phase} distance`);approx(f[a+9],r.u,`${phase} baryU`);approx(f[a+10],r.v,`${phase} baryV`);
            assert.equal(f[a+11],Number(r.front),`${phase} winding`);
            approx(f[a+12],r.u,`${phase} UV.x`);approx(f[a+13],r.v,`${phase} UV.y`);
            approx(f[a+20],r.u+r.v*(128/255),`${phase} authored Col red`);
            const face=expected[r.ordinal],rawNormal=cross(sub(face[1],face[0]),sub(face[2],face[0]));
            const normal=mul(rawNormal,(r.front?1:-1)/Math.hypot(...rawNormal));
            assert.equal(f[a+27],1,`${phase} actual resolved attributes eligible`);
            normal.forEach((v,k)=>approx(f[a+24+k],v,`${phase} actual geometric normal ${k}`));
          }
        });
      }
      for(let route=2;route<4;route++){
        const f=new Float32Array(raw[route]);
        ref.forEach((r,i)=>{
          assert.equal(f[i*4],Number(Boolean(r)),`${phase} inline${route} ${rayCases[i].name}`);
          assert.equal(f[i*4+1],Number(!r));
          if(r){approx(f[i*4+2],r.t,`${phase} inline distance`);assert.equal(f[i*4+3],r.ordinal);}
        });
      }
      const si=new Float32Array(raw[4]),sw=new Uint32Array(sv),sh=new Float32Array(sv);
      ref.forEach((r,i)=>{
        assert.equal(sw[i*8+4]&GI_CWBVH8_SHADOW_UNKNOWN,0,`${phase} standalone shadow UNKNOWN`);
        assert.equal(Boolean(sw[i*8+4]&GI_CWBVH8_SHADOW_OCCLUDED),Boolean(r));
        assert.ok(si[i*4+3]>=0,`${phase} inline shadow unresolved`);
        approx(si[i*4],r?0:1,`${phase} inline shadow`);
        if(r){approx(sh[i*8+3],r.t,`${phase} shadow distance`);approx(si[i*4+3],r.t,`${phase} inline shadow distance`);}
      });
      evidence.push({phase,rays:n,actualHits:ref.filter(Boolean).length,windGeneration,rasterHits,rasterMisses,
        sample:rayCases.map((r,i)=>({name:r.name,expected:ref[i],cachedDistance:new Float32Array(raw[0])[i*GI_SCENE_HIT_BYTES/4+8]}))});
    }
    return {status:"PASS",source:"one real cooked authored-color triangle; actual low-level GPU depth raster with Native shared vertex kernel (not full camera graph)",
      actualConsumers:["world-cached","world-uncached","shadow-standalone","shadow-inline","legacy-closest","Core8-closest"],evidence};
  }finally{
    for(const q of queries)q.destroy();
    lease?.release();for(const b of buffers)b.destroy();for(const t of textures)t.destroy();
    products.destroy();graphics.destroy();
  }
}
