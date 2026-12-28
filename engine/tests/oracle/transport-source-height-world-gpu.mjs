import {giSourceHeightHitBytes} from "../../.test-dist/shaders/gi/gi_source_height_context.js";
import assert from "node:assert/strict";
import {armCaptureOverrides,clearCaptureOverrides} from "../../.test-dist/devtools/CaptureOverrides.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE, packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { createDefaultWebGeometryCookerModule, encodeWebCanonicalGeometryV1, encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION, WEB_GEOMETRY_ATTRIBUTE_UV0, WEB_GEOMETRY_ATTRIBUTE_COLOR,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS, WEB_GEOMETRY_MESHLET_OPAQUE } from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { GiSceneMaterials,setGiLinkedRoutePlanCapture,giLinkedRoutePlanEvidence } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import { giResolveHitMaterialBindings } from "../../.test-dist/render/gi/GiHitMaterial.js";
import { GI_SECONDARY_MEDIUM_BYTES } from "../../.test-dist/shaders/gi/gi_secondary_medium.js";
import { GI_FORWARD_PREPARE_WGSL,giForwardPathBytes,giForwardPathArenaBytes } from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES, GI_SECONDARY_MATERIAL_BYTES } from "../../.test-dist/shaders/gi/gi_scene_material.js";
import { AppearanceGraphBuilder, snapshotAppearanceTexture } from "../../.test-dist/material/AppearanceGraph.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { StandardMaterial, materialOpticalMedium } from "../../.test-dist/material/StandardMaterial.js";
import { giSecondaryOpticsWords } from "../../.test-dist/shaders/gi/gi_secondary_dielectric.js";
import { GI_DIELECTRIC_TRANSPORT_WGSL } from "../../.test-dist/shaders/gi/gi_dielectric_transport.js";
import { GI_SECONDARY_NUMERIC_WGSL,GI_SECONDARY_BRDF_WGSL,giSecondaryMediumInitWgsl } from "../../.test-dist/shaders/gi/gi_forward_secondary.js";
import { GI_SCENE_RAY_WGSL } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../../.test-dist/shaders/gi/gi_secondary_material.js";
import { configureAuthoredDeltaGlass } from "../../.test-dist/material/InternalAuthoredHeightMaterial.js";
import { configureAuthoredIndependentClosure } from "../../.test-dist/material/InternalAuthoredSourceGraph.js";
import { authoredHeightNormal, authoredSpecularNormal } from "../../.test-dist/shaders/authored_height_bump.js";
import { TextureResidency } from "../../.test-dist/gpu/TextureResidency.js";
import {buildUberStandardSceneProfile,createUberStandardMaterialBindings,uberStandardRequiredBanks,uberExactSecondaryNeutralSource,uberExactSecondarySamplesQualified} from "../../.test-dist/gpu/UberStandardMaterialBindings.js";
import {planNativeMaterialPhysicalBanks} from "../../.test-dist/gpu/NativeMaterialPhysicalBanks.js";
import { authoredTexture,evaluationImageKernels,fixtureImageBatch,releaseFixtureTexture } from "./texture-fixture.mjs";

// Actual cooked source triangle, two real ray cone footprints, independent UV
// and object-height lobes, actual vertex Col C/X/Y. The CPU truth uses only the
// known geometry and exact analytic heights, never the shader's sampled result.
export async function runTransportSourceHeightWorldGpu(device,{textureHeight=false}={}){
  const graphics=new GraphicsContext(device,undefined,{},undefined,undefined,textureHeight?await evaluationImageKernels():undefined),products=new GeometryProductMultiRuntimeV1(device,{metadataBytes:4*1024*1024,residency:{configuredCapacityBytes:16*1024*1024}});
  const buffers=[],rw=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  const make=(name,size,usage=rw,data)=>{let b=device.createBuffer({label:name,size,usage});buffers.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
  let query,lease,materials,residency,heightTexture,ordinaryTexture,ordinaryOld,ordinaryUber,linkedOld,linkedNew;
  const n=3,half=1/Math.SQRT2,u=.35,v=.4, radii=[.03,.12], points=[[0,0,0],[0,2,0],[0,2,2]],cols=[[0,0,0,1],[1,0,0,1],[128/255,0,0,1]],uvs=[[0,0],[1,0],[0,1]];
  // Known exact R8 alpha mica: nonlinear x, mixed xy, no compression error.
  const alphaTexel=(x,y)=>(16+12*x+8*y+5*x*x+3*x*y)/255;
  const tex=(u,v)=>{
    const px=u*4-.5,py=v*4-.5,x=Math.floor(px),y=Math.floor(py),fx=px-x,fy=py-y;
    const [a,b,c,d]=[alphaTexel(x,y),alphaTexel(x+1,y),alphaTexel(x,y+1),alphaTexel(x+1,y+1)];
    return [a*(1-fx)*(1-fy)+b*fx*(1-fy)+c*(1-fx)*fy+d*fx*fy,4*((b-a)*(1-fy)+(d-c)*fy),4*((c-a)*(1-fx)+(d-b)*fx)];
  };
  const eps=3e-4,approx=(a,b,label)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<eps,label+" "+a+" vs "+b);
  const read=async b=>{await b.mapAsync(GPUMapMode.READ);const a=b.getMappedRange().slice(0);b.unmap();return a;};
  try{
    const verts=new Float32Array(3*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
    points.forEach((p,i)=>{const off=i*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;verts.set(p,off);verts.set(uvs[i],off+10);verts.set(cols[i],off+14);});
    const canonical=encodeWebCanonicalGeometryV1([{materialId:0,vertices:verts,indices:Uint32Array.of(0,1,2),generateNormals:true,meshletFlags:WEB_GEOMETRY_MESHLET_OPAQUE,
      attributeMask:WEB_GEOMETRY_ATTRIBUTE_POSITION|WEB_GEOMETRY_ATTRIBUTE_UV0|WEB_GEOMETRY_ATTRIBUTE_COLOR}]);
    const cooker=await createDefaultWebGeometryCookerModule();
    const cooked=await cookWasmGeometryProductRevisionV1(cooker,canonical,encodeWebGeometryCookRecipeV1(),{
      producerId:"transport-source-height",producerVersion:"1",revision:1,sourceIdentityKind:"content-sha256",sourceIdentityHash:new Uint8Array(32).fill(0x73),maxDecodedProductBytes:8*1024*1024});
    const loaded=await products.load({descriptor:cooked.product,readPage:cooked.readPage.bind(cooked),release:cooked.release.bind(cooked)});
    lease=loaded.residency.retainQueryGeometry(undefined,4*1024*1024);
    const flags=GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.DoubleSided|GPU_INSTANCE_FLAGS.AuthoredSourceObjectPosition|GPU_INSTANCE_FLAGS.AuthoredSourceHeight;
    const matrix=Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1);
    const instance=packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,
      instanceLifetimeGeneration:1,materialHandle:0,flags,debugId:1,boundsSphere:[0,1,1,Math.SQRT2],boundsMin:[0,0,0],boundsMax:[0,2,2],
      currentObjectToWorld:matrix,previousObjectToWorld:matrix});
    const instances=new Uint8Array(4*GPU_INSTANCE_RECORD_STRIDE);instances.set(instance);
    for(let i=1;i<4;i++){
      const shifted=matrix.slice();shifted[13]=i*4;
      const actual=packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,
        instanceLifetimeGeneration:1,materialHandle:i,flags,debugId:i+1,boundsSphere:[0,1,1,Math.SQRT2],boundsMin:[0,0,0],boundsMax:[0,2,2],
        currentObjectToWorld:shifted,previousObjectToWorld:shifted});
      instances.set(actual,i*GPU_INSTANCE_RECORD_STRIDE);
    }
    const source={sourceSnapshot:make("actual source",instances.byteLength,rw,instances),count:4,records:make("actual transforms",512),bounds:make("actual bounds",128),
      geometryKeys:Uint32Array.from(Array.from({length:4},()=>[lease.productTableSlot,lease.productGeneration,lease.assetReferenceBegin]).flat()),instanceFlags:Uint32Array.of(flags,flags,flags,flags),physicalSlots:Uint32Array.of(0,1,2,3)};
    const lineage=make("lineage",64,rw,Uint32Array.of(1,1,0,1,2,1,0,1,3,1,0,1,4,1,0,1));
    const trans=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:geometryQueryTransformsWgsl()}),entryPoint:"main"}});
    const tg=device.createBindGroup({layout:trans.getBindGroupLayout(0),entries:[source.sourceSnapshot,lineage,source.records,source.bounds].map((buffer,binding)=>({binding,resource:{buffer}}))});
    query=await GiSceneQuery.create(device,source,[lease],8*1024*1024,undefined,undefined,true,true,undefined,"TRANSPORT source-height",true);
    assert.equal(query.sourceHeightContextReady,true);
    const mat=new StandardMaterial(),g=new AppearanceGraphBuilder(),uv=g.input("uv0",2,"surface",undefined,"uv0"),col=g.input("vertexColor",3,"geometry",{low:0,high:1}),
      local=g.input("_eeSourceObjectPosition",3,"geometry"),ux=g.swizzle(uv,[0]),red=g.swizzle(col,[0]),z=g.swizzle(local,[2]);
    let dh=g.operation("add",g.operation("multiply",ux,ux),g.operation("multiply",red,g.constant(.25)));const gh=g.operation("multiply",z,z);
    if(textureHeight){
      heightTexture=await authoredTexture("base-color-srgb",(x,y)=>[255,255,255,Math.round(255*alphaTexel(x,y))],4);
      mat.texture_albedo=heightTexture;
      const t=g.texture(snapshotAppearanceTexture(heightTexture,"linear-alpha"),uv);
      dh=g.operation("add",dh,g.operation("multiply",g.swizzle(t,[3]),g.constant(.4)));
    }
    g.output("_eeClosureDiffuse",g.constant([.4,.3,.2]));g.output("_eeClosureGlossy",g.constant([.12,.1,.08]));g.output("_eeClosureRoughness",g.constant(.3));g.output("_eeClosureDistribution",g.constant(2));
    for(const [l,h] of [["Diffuse",dh],["Glossy",gh]]){g.output("_eeClosure"+l+"Height",h);g.output("_eeClosure"+l+"Strength",g.constant(1));g.output("_eeClosure"+l+"Distance",g.constant(.1));}
    configureAuthoredIndependentClosure(mat,g.build());
    const graph=compileCanonicalMaterial(mat).appearance;
    let materialSource={graph,bindingSet:{id:1,generation:1,bankDescriptors:[],textureBanks:[]},textureRoutingRefs:new Map(),textureMipRanges:new Map(),texturePublications:new Map(),obtainSampler:()=>{throw Error("analytic fixture no sampler");},group:1};
    if(textureHeight){
      residency=new TextureResidency(graphics);await residency.prepare();
      const publication=GPUCommandContext.create(graphics,"Renderer/GpuRenderWorld/residency-transaction");
      try{
        const stage=residency.stage([mat],publication);
        await residency.uploadImages(stage.materials,publication,record=>fixtureImageBatch(graphics,record));
        publication.finish();await publication.gpuDone;
        materialSource={graph,bindingSet:stage.bindings.bindingSets.find(set=>set.id===stage.materialBindingSetIds.get(mat)),
          textureRoutingRefs:stage.materialTextureRoutingRefs.get(mat),textureMipRanges:stage.textureMipRanges,texturePublications:stage.surfacePublications,
          obtainSampler:descriptor=>graphics.samplers.obtain(descriptor),group:1};
      }finally{if(!publication.closed)publication.abort();}
    }
    const resolved=giResolveHitMaterialBindings(materialSource,false), exactResolved=giResolveHitMaterialBindings(materialSource,false,true);
    assert.equal(resolved.ok,true);assert.equal(exactResolved.ok,true);
    const route=r=>[{slot:0,bindingSet:1,material:r.material,materialConstants:Float32Array.from([...r.material.program.constants,0,0]),coverage:null,coverageConstants:null,emissionBound:0}];
    materials=await GiSceneMaterials.create(device,{publication:{materialSlotCount:1},valid:true,release(){},releaseAfter:()=>Promise.resolve()},
      route(resolved),n,4*1024*1024,undefined,false,route(exactResolved));
    assert.equal(materials.hasSourceHeight,true);
    assert.equal(materials.secondaryExact,true,materials.secondaryUnavailableReason??"exact source profile missing");
    const rayData=new ArrayBuffer(n*GI_SCENE_RAY_BYTES),rf=new Float32Array(rayData),ru=new Uint32Array(rayData);
    radii.forEach((r,i)=>{let s=i*GI_SCENE_RAY_BYTES/4;rf.set([5,2*(u+v),2*v,.01,-1,0,0,8],s);ru[s+9]=1;rf[s+10]=r/5;});
    const pointAt=2*GI_SCENE_RAY_BYTES/4;rf.set([5,2*(u+v),2*v,.01,-1,0,0,8],pointAt);ru[pointAt+9]=1;rf[pointAt+10]=-1;
    const rays=make("actual cone rays",rayData.byteLength,rw,rayData),hits=make("qualified hit+tail",giSourceHeightHitBytes(n)),
      selectiveData=rayData.slice(0),selectiveFloats=new Float32Array(selectiveData),
      selectiveRaw=make("actual packed stale context control",giSourceHeightHitBytes(n),GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),
      selectiveRays=(()=>{selectiveFloats[4]=1;return make("actual miss plus valid sibling rays",selectiveData.byteLength,rw,selectiveData);})(),
      out=make("actual normal material",n*GI_SCENE_MATERIAL_BYTES),negative=make("missing tail output",n*GI_SCENE_MATERIAL_BYTES);
    const exact=make("exact source closure",n*GI_SECONDARY_MATERIAL_BYTES),badExact=make("unknown exact source closure",n*GI_SECONDARY_MATERIAL_BYTES),
      exactStatus=make("exact sidecar route status",n*GI_SCENE_MATERIAL_BYTES);
    const rawHit=make("read actual hits",hits.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),rawMat=make("read actual source normals",out.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),
      rawBad=make("read missing context",negative.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),
      rawExact=make("read exact unquantized source",exact.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),
      rawBadExact=make("read exact missing context",badExact.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
    const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    try{
      const pass=cmd.gpu_encoder.beginComputePass();pass.setPipeline(trans);pass.setBindGroup(0,tg);pass.dispatchWorkgroups(1);pass.end();
      query.encode(cmd,rays,hits,n,0,0,undefined,undefined,0,0,undefined,true);
      materials.encode(cmd,hits,out,false,undefined,n,undefined,undefined,0,324,"Transport source",undefined,0,0,undefined,0,true);
      materials.encode(cmd,hits,negative,false,undefined,n);
      materials.encode(cmd,hits,exactStatus,false,undefined,n,undefined,undefined,0,324,"Transport exact source",undefined,0,0,undefined,0,true,exact);
      materials.encode(cmd,hits,exactStatus,false,undefined,n,undefined,undefined,0,324,"Transport exact missing",undefined,0,0,undefined,0,false,badExact);
      cmd.copyBufferToBuffer(exact,0,rawExact,0,exact.size);cmd.copyBufferToBuffer(badExact,0,rawBadExact,0,badExact.size);
      cmd.copyBufferToBuffer(hits,0,rawHit,0,hits.size);cmd.copyBufferToBuffer(out,0,rawMat,0,out.size);cmd.copyBufferToBuffer(negative,0,rawBad,0,negative.size);
      // Reuse the exact live packed context allocation. Lane0 misses while
      // lane1 owns the other half and lane2 owns the odd final half.
      query.encode(cmd,selectiveRays,hits,n,0,0,undefined,undefined,0,0,undefined,true);
      cmd.copyBufferToBuffer(hits,0,selectiveRaw,0,hits.size);
      query.encode(cmd,rays,hits,n,0,0,undefined,undefined,0,0,undefined,true);
      cmd.finish();await cmd.gpuDone;
    }finally{if(!cmd.closed)cmd.abort();}
    const hRaw=await read(rawHit),mRaw=await read(rawMat),bad=new Float32Array(await read(rawBad)),h=new Float32Array(hRaw),hu=new Uint32Array(hRaw),mf=new Float32Array(mRaw),mu=new Uint32Array(mRaw);
    const packedSelective=await read(selectiveRaw),ps=new Float32Array(packedSelective),pu=new Uint32Array(packedSelective);
    const tail=(i)=>n*GI_SCENE_HIT_BYTES/4+i*24;
    assert.equal(hits.size,(n+Math.ceil(n/2))*GI_SCENE_HIT_BYTES);
    assert.equal(pu[0],0,"actual selective miss");
    assert.equal(ps[tail(0)+7],0,"old positive half validity cannot leak after actual miss");
    assert.equal(ps[tail(1)+7],1,"concurrent sibling finite context preserved");
    assert.equal(ps[tail(2)+7],2,"odd final point context preserved");
    const exactRaw=await read(rawExact),ef=new Float32Array(exactRaw),eu=new Uint32Array(exactRaw),be=new Float32Array(await read(rawBadExact));
    const rows=[];
    for(let i=0;i<radii.length;i++){
      const r=radii[i],a=i*GI_SCENE_HIT_BYTES/4,t=tail(i),m=i*GI_SCENE_MATERIAL_BYTES/4;
      assert.equal(hu[a],1);approx(h[a+8],5,"true world hit");approx(h[a+9],u,"bary U");approx(h[a+10],v,"bary V");
      assert.equal(h[t+7],1);assert.equal(mf[m+3],2);assert.ok(mu[m+7]&0x08000000);assert.ok(bad[m+3]<0,"no source context must be explicitly unsupported");
      const dx=[0,r*half,r*half],dy=[0,-r*half,r*half];
      dx.forEach((x,k)=>approx(h[t+k],x,"actual dPdx"));dy.forEach((x,k)=>approx(h[t+4+k],x,"actual dPdy"));
      const baryPoints=[[u,v],[u,v+r*half/2],[u-r*half,v+r*half/2]];
      const hd=baryPoints.map(([u,v])=>u*u+.25*(u+v*128/255)+(textureHeight?.4*tex(u,v)[0]:0)),hg=baryPoints.map(([,v])=>(2*v)**2);
      const expectedD=authoredHeightNormal([1,0,0],dx,dy,hd,1,.1,1),expectedG=authoredHeightNormal([1,0,0],dx,dy,hg,1,.1,1);
      expectedD.forEach((x,k)=>approx(mf[m+8+k],x,"actual diffuse source normal"));expectedG.forEach((x,k)=>approx(mf[m+4+k],x,"actual glossy source normal"));
      const q=i*GI_SECONDARY_MATERIAL_BYTES/4,correctedG=authoredSpecularNormal([1,0,0],[1,0,0],expectedG);
      assert.equal(ef[q+23],1,"qualified exact sidecar");
      assert.equal(eu[q+15],2,"actual Beckmann source distribution");
      assert.equal(be[q+23],0,"missing source context cannot be exact");
      expectedD.forEach((x,k)=>approx(ef[q+8+k],x,"exact diffuse source normal"));
      correctedG.forEach((x,k)=>approx(ef[q+12+k],x,"exact outgoing glossy source normal"));
      [0.4,0.3,0.2].forEach((x,k)=>assert.ok(Math.abs(ef[q+k]-x)<1e-6,"unquantized source diffuse"));
      [.12,.1,.08].forEach((x,k)=>assert.ok(Math.abs(ef[q+4+k]-x)<1e-6,"unquantized source glossy"));
      assert.ok(Math.abs(ef[q+11]-.3)<1e-6,"unquantized source roughness");
      rows.push({radius:r,expectedD,expectedG,actualD:Array.from(mf.slice(m+8,m+11)),actualG:Array.from(mf.slice(m+4,m+7)),negativeReason:bad[m+3],
        exactD:Array.from(ef.slice(q+8,q+11)),exactG:Array.from(ef.slice(q+12,q+15)),exactStatus:ef[q+23]});
    }
    assert.ok(Math.abs(rows[0].actualG[2]-rows[1].actualG[2])>1e-3,"nonlinear actual source footprint distinction");
    const p=2*GI_SCENE_HIT_BYTES/4,q=2*GI_SECONDARY_MATERIAL_BYTES/4,t=tail(2),m=2*GI_SCENE_MATERIAL_BYTES/4;
    assert.equal(hu[p],1,"actual point geometry hit");assert.equal(h[p+27],2,"source point tag");assert.equal(h[t+7],2,"true tangent Jacobian tail marker");
    assert.equal(ef[q+23],1,"qualified intrinsic source point must execute");assert.equal(be[q+23],0,"point missing actual Jacobian must remain unresolved");
    assert.ok(mf[m+3]<0,"old legacy route cannot treat a derivative-free point as a finite footprint");
    const T=[0,half,half],B=[0,-half,half];
    T.forEach((x,k)=>approx(h[t+k],x,"actual point tangent"));B.forEach((x,k)=>approx(h[t+4+k],x,"actual point bitangent"));
    const [value,dtdu,dtdv]=tex(u,v),du=2*u+.25+(textureHeight?.4*dtdu:0),dv=.25*128/255+(textureHeight?.4*dtdv:0);
    const dD=[0,dv*half/2,-du*half+dv*half/2],dG=[0,4*v*half,4*v*half];
    const expectedD=authoredHeightNormal([1,0,0],T,B,dD,1,.1,1);
    const expectedG=authoredSpecularNormal([1,0,0],[1,0,0],authoredHeightNormal([1,0,0],T,B,dG,1,.1,1));
    expectedD.forEach((x,k)=>approx(ef[q+8+k],x,"exact intrinsic diffuse normal"));
    expectedG.forEach((x,k)=>approx(ef[q+12+k],x,"exact intrinsic outgoing glossy normal"));
    // Mixed actual nearest source identities, two distinct exact Native
    // graph evaluators sharing physical texture/sampler resources. A third
    // valid analytic graph has a different binding profile in texture mode;
    // slot2 has a genuine actual geometry hit but no registered material.
    const linkedGraph=(withTexture,color,distribution)=>{
      const m=new StandardMaterial(),builder=new AppearanceGraphBuilder(),uv=builder.input("uv0",2,"surface",undefined,"uv0");
      const ux=builder.swizzle(uv,[0]);let hh=builder.operation("multiply",ux,ux);
      if(withTexture){const t=builder.texture(snapshotAppearanceTexture(heightTexture,"linear-alpha"),uv);hh=builder.operation("add",hh,builder.operation("multiply",builder.swizzle(t,[3]),builder.constant(.85)));}
      builder.output("_eeClosureDiffuse",builder.constant(color));builder.output("_eeClosureGlossy",builder.constant([.15,.06,.09]));builder.output("_eeClosureRoughness",builder.constant(.45));builder.output("_eeClosureDistribution",builder.constant(distribution));
      builder.output("_eeClosureDiffuseHeight",hh);builder.output("_eeClosureDiffuseStrength",builder.constant(.7));builder.output("_eeClosureDiffuseDistance",builder.constant(.08));
      configureAuthoredIndependentClosure(m,builder.build());return compileCanonicalMaterial(m).appearance;
    };
    const ordinaryGraph=(color)=>{const m=new StandardMaterial();m.diffuse_color.setRGB(...color);m.metallic_factor=0;m.roughness_factor=.45;return compileCanonicalMaterial(m).appearance;};
    const src1={...materialSource,graph:textureHeight?linkedGraph(true,[.12,.57,.31],1):ordinaryGraph([.12,.57,.31])};
    const src3={...materialSource,graph:textureHeight?linkedGraph(false,[.63,.11,.47],2):ordinaryGraph([.63,.11,.47]),bindingSet:{id:2,generation:1,bankDescriptors:[],textureBanks:[]},textureRoutingRefs:new Map(),textureMipRanges:new Map(),texturePublications:new Map()};
    const r1=giResolveHitMaterialBindings(src1,false),e1=giResolveHitMaterialBindings(src1,false,true),r3=giResolveHitMaterialBindings(src3,false),e3=giResolveHitMaterialBindings(src3,false,true);
    assert.ok(r1.ok&&e1.ok&&r3.ok&&e3.ok,"distinct actual source graphs lower exactly");
    const srcRoute=(slot,bindingSet,res)=>({slot,bindingSet,material:res.material,materialConstants:Float32Array.from([...res.material.program.constants,0,0]),coverage:null,coverageConstants:null,emissionBound:0});
    // In analytic mode the first representative is truly ordinary; only
    // the second linked member (slot0) needs actual source height.
    const oldRoutes=[srcRoute(0,1,resolved),srcRoute(1,1,r1),srcRoute(3,2,r3)],exactRoutes=textureHeight?[srcRoute(0,1,exactResolved),srcRoute(1,1,e1),srcRoute(3,2,e3)]:[srcRoute(1,1,e1),srcRoute(0,1,exactResolved),srcRoute(3,2,e3)];
    const lease4=()=>({publication:{materialSlotCount:4},valid:true,release(){},releaseAfter:()=>Promise.resolve()});
    armCaptureOverrides(["revert.transport-linked-secondary-routes"]);
    try{linkedOld=await GiSceneMaterials.create(device,lease4(),oldRoutes,4,4*1024*1024,undefined,false,exactRoutes);}finally{clearCaptureOverrides();}
    setGiLinkedRoutePlanCapture(true);
    try{linkedNew=await GiSceneMaterials.create(device,lease4(),oldRoutes,4,4*1024*1024,undefined,false,exactRoutes);}finally{setGiLinkedRoutePlanCapture(false);}
    const linkedPlan=giLinkedRoutePlanEvidence(device);
    assert.equal(linkedOld.secondaryRouteCount,3);
    assert.equal(linkedNew.secondaryRouteCount,2,"actual bounded linked pair route count must decrease: "+JSON.stringify(linkedPlan));
    assert.equal(linkedOld.hasSourceHeight,true);
    assert.equal(linkedNew.hasSourceHeight,true,"actual linked member, not representative, owns height profile");
    const mixedData=new ArrayBuffer(4*GI_SCENE_RAY_BYTES),mixedF=new Float32Array(mixedData),mixedU=new Uint32Array(mixedData);
    for(let i=0;i<4;i++){const j=i*GI_SCENE_RAY_BYTES/4;mixedF.set([5,2*(u+v)+i*4,2*v,.01,-1,0,0,8],j);mixedU[j+9]=1;mixedF[j+10]=i===1?-1:.02;}
    const mixedRays=make("actual mixed source rays",mixedData.byteLength,rw,mixedData),mixedHits=make("actual mixed exact first identity",giSourceHeightHitBytes(4));
    const mixedStatus=make("actual mixed route status",4*GI_SCENE_MATERIAL_BYTES),mixedA=make("actual independent exact material A",4*GI_SECONDARY_MATERIAL_BYTES),mixedB=make("actual linked exact material B",4*GI_SECONDARY_MATERIAL_BYTES);
    const mixedRa=make("read actual independent route A",mixedA.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),mixedRb=make("read actual linked route B",mixedB.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),mixedRh=make("read actual mixed hit identity",mixedHits.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
    const mixedCmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    try{
      query.encode(mixedCmd,mixedRays,mixedHits,4,0,0,undefined,undefined,0,0,undefined,linkedNew.hasSourceHeight);
      linkedOld.encode(mixedCmd,mixedHits,mixedStatus,false,undefined,4,undefined,undefined,0,324,"actual independent native graphs",undefined,0,0,undefined,0,true,mixedA);
      linkedNew.encode(mixedCmd,mixedHits,mixedStatus,false,undefined,4,undefined,undefined,0,324,"actual linked native graphs",undefined,0,0,undefined,0,linkedNew.hasSourceHeight,mixedB);
      mixedCmd.copyBufferToBuffer(mixedA,0,mixedRa,0,mixedA.size);mixedCmd.copyBufferToBuffer(mixedB,0,mixedRb,0,mixedB.size);mixedCmd.copyBufferToBuffer(mixedHits,0,mixedRh,0,mixedHits.size);
      mixedCmd.finish();await mixedCmd.gpuDone;
    }finally{if(!mixedCmd.closed)mixedCmd.abort();}
    const mixedWordsA=new Uint32Array(await read(mixedRa)),mixedWordsB=new Uint32Array(await read(mixedRb)),mixedHitWords=new Uint32Array(await read(mixedRh)),mixedValues=new Float32Array(mixedWordsB.buffer);
    assert.deepEqual(Array.from({length:4},(_,i)=>mixedHitWords[i*GI_SCENE_HIT_BYTES/4+2]),[0,1,2,3],"actual geometry source material identities");
    assert.deepEqual(mixedWordsB,mixedWordsA,"linked exact Native full 96B sidecar bitwise invariant");
    assert.deepEqual(Array.from({length:4},(_,i)=>mixedValues[i*24+23]),[1,1,0,1],"valid, texture/height point, actual missing slot, independent exact source");
    assert.ok(mixedValues[0]!==mixedValues[24]&&mixedValues[24]!==mixedValues[72],"distinct actual authored closure output");
    const linkedExact={before:linkedOld.secondaryRouteCount,after:linkedNew.secondaryRouteCount,rows:4,bitwise:true,actualMissing:true,actualTextureProfile:textureHeight,representativeOrdinary:!textureHeight,hasSourceHeight:linkedNew.hasSourceHeight,plan:linkedPlan};
    let exactUber=null;
    if(textureHeight){
      // Actual ordinary canonical resident texture uses the same real
      // geometry hit identities, two existing footprints and one true point.
      // No synthetic exact sidecar, no mip/visibility substitution.
      const ordinary=new StandardMaterial();
      ordinary.diffuse_color.set(.63,.47,.81,1);ordinary.metallic_factor=.31;ordinary.roughness_factor=.43;ordinary.specular_factor=.35;
      const epsilon=new StandardMaterial();epsilon.diffuse_roughness_factor=.00001;
      assert.equal(uberExactSecondaryNeutralSource(ordinary,undefined),true);
      assert.equal(uberExactSecondaryNeutralSource(epsilon,undefined),false,"positive EON is not neutral even below raster fast-tier epsilon");
      assert.equal(uberExactSecondaryNeutralSource(mat,undefined),false,"authored independent graph is never ordinary Uber");
      ordinaryTexture=await authoredTexture("base-color-srgb",(x,y)=>[35+20*x+13*y,60+14*y+3*x,90+7*x+12*y,255],4);
      ordinary.texture_albedo=ordinaryTexture;
      const ordinaryCanonical=compileCanonicalMaterial(ordinary),samples=ordinaryCanonical.samples;
      assert.equal(uberExactSecondarySamplesQualified(samples),true,"actual resident ordinary source qualifies exact consumed channels");
      const pub=GPUCommandContext.create(graphics,"Renderer/GpuRenderWorld/residency-transaction");
      let stage;
      try{stage=residency.stage([ordinary],pub);await residency.uploadImages(stage.materials,pub,record=>fixtureImageBatch(graphics,record));pub.finish();await pub.gpuDone;}finally{if(!pub.closed)pub.abort();}
      const set=stage.bindings.bindingSets.find(e=>e.id===stage.materialBindingSetIds.get(ordinary)),refs=stage.materialTextureRoutingRefs.get(ordinary),sampler=d=>graphics.samplers.obtain(d);
      const src={graph:ordinaryCanonical.appearance,bindingSet:set,textureRoutingRefs:refs,textureMipRanges:stage.textureMipRanges,texturePublications:stage.surfacePublications,obtainSampler:sampler,group:1};
      const legacyOrdinary=giResolveHitMaterialBindings(src,false),oldExact=giResolveHitMaterialBindings(src,false,true);
      assert.equal(legacyOrdinary.ok,true);assert.equal(oldExact.ok,true);
      const sceneProfile=buildUberStandardSceneProfile([{samples,tier:"fast",masked:false,bindingSet:set,textureRefs:refs}],stage.textureMipRanges,stage.surfacePublications,sampler);
      const required=uberStandardRequiredBanks(samples,"fast",false,set,refs,stage.surfacePublications);
      const [physicalProfile]=planNativeMaterialPhysicalBanks([{banks:required,limit:Math.min(16,device.limits.maxSampledTexturesPerShaderStage)}]);
      const uberBindings=createUberStandardMaterialBindings({material:ordinary,samples,tier:"fast",masked:false,usesVt:false,secondaryPoint:true,bindingSet:set,physicalProfile,sceneProfile,textureRoutingRefs:refs,textureMipRanges:stage.textureMipRanges,texturePublications:stage.surfacePublications,obtainSampler:sampler,group:1});
      const source=(binding)=>{const p=binding.program,c=new Float32Array(p.constants.length+2+Math.max(1,p.inputCount)*4);c.set(p.constants);return [{slot:0,bindingSet:1,material:binding,materialConstants:c,coverage:null,coverageConstants:null,emissionBound:0}];};
      const fakeLease=()=>({publication:{materialSlotCount:1},valid:true,release(){},releaseAfter:()=>Promise.resolve()});
      ordinaryOld=await GiSceneMaterials.create(device,fakeLease(),source(legacyOrdinary.material),n,4*1024*1024,undefined,false,source(oldExact.material));
      ordinaryUber=await GiSceneMaterials.create(device,fakeLease(),source(legacyOrdinary.material),n,4*1024*1024,undefined,false,source(uberBindings));
      assert.equal(ordinaryOld.secondaryExact,true,ordinaryOld.secondaryUnavailableReason??"canonical exact ordinary");
      assert.equal(ordinaryUber.secondaryExact,true,ordinaryUber.secondaryUnavailableReason??"Uber exact ordinary");
      const oldOut=make("actual ordinary canonical sidecar",n*GI_SECONDARY_MATERIAL_BYTES),newOut=make("actual ordinary Uber sidecar",n*GI_SECONDARY_MATERIAL_BYTES),status=make("actual ordinary legacy status",n*GI_SCENE_MATERIAL_BYTES);
      const rb=[oldOut,newOut].map(b=>make("read actual ordinary",b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ));
      const comparison=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      try{ordinaryOld.encode(comparison,hits,status,false,undefined,n,undefined,undefined,0,324,"ordinary canonical",undefined,0,0,undefined,0,false,oldOut);
        ordinaryUber.encode(comparison,hits,status,false,undefined,n,undefined,undefined,0,324,"ordinary exact Uber",undefined,0,0,undefined,0,false,newOut);
        comparison.copyBufferToBuffer(oldOut,0,rb[0],0,oldOut.size);comparison.copyBufferToBuffer(newOut,0,rb[1],0,newOut.size);comparison.finish();await comparison.gpuDone;
      }finally{if(!comparison.closed)comparison.abort();}
      const oldWords=new Uint32Array(await read(rb[0])),newWords=new Uint32Array(await read(rb[1]));
      const oldFloats=new Float32Array(oldWords.buffer);for(let i=0;i<n;i++)assert.equal(oldFloats[i*24+23],1,"actual ordinary source qualified");
      assert.deepEqual(newWords,oldWords,"actual exact Uber all secondary fields bitwise identical, including real point and two footprints");
      exactUber={status:"PASS",rows:n,bitwise:true,pointF90:oldFloats[2*24+7],actualNeutralNegative:true};
    }
    return {status:"PASS",scope:"Actual cooked triangle + production world query attributes + GiSceneMaterials route; two physical footprints and true intrinsic point Jacobian, independent UV/Col and object-position source normals; missing-tail negative",rows,exactUber,linkedExact,packedContext:{logicalCount:n,actualBytes:hits.size,previousBytes:2*n*GI_SCENE_HIT_BYTES,realMissInvalid:true,finiteSibling:true,oddPoint:true},
      point:{textureHeight,exactTexelHeight:value,gradient:[du,dv],expectedD,expectedG,actualD:Array.from(ef.slice(q+8,q+11)),actualG:Array.from(ef.slice(q+12,q+15)),status:ef[q+23],missingStatus:be[q+23]}};
  }finally{clearCaptureOverrides();linkedOld?.destroy();linkedNew?.destroy();ordinaryOld?.destroy();ordinaryUber?.destroy();materials?.destroy();residency?.destroy();if(ordinaryTexture)releaseFixtureTexture(ordinaryTexture);if(heightTexture)releaseFixtureTexture(heightTexture);query?.destroy();lease?.release();for(const b of buffers)b.destroy();products.destroy();graphics.destroy();}
}

export async function runTransportSourceHeightPointTextureGpu(device){
  return runTransportSourceHeightWorldGpu(device,{textureHeight:true});
}


/** Real closed triangular-prism geometry, current transparent entry and exit,
 * and adjacent ordinary extended material. Exactly authored physical source
 * fields are tested, not a synthetic hand-filled GPU sidecar. */
export async function runTransportSecondarySourceGpu(device){
  const graphics=new GraphicsContext(device),products=new GeometryProductMultiRuntimeV1(device,{metadataBytes:4*1024*1024,residency:{configuredCapacityBytes:16*1024*1024}});
  const buffers=[],owners=[],rw=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  const make=(name,size,usage=rw,data)=>{const b=device.createBuffer({label:name,size,usage});buffers.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
  const read=async b=>{await b.mapAsync(GPUMapMode.READ);const a=b.getMappedRange().slice(0);b.unmap();return a;};
  const near=(a,b,label)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<2e-5,label+":"+a+" vs "+b);
  let query,lease;
  try{
    const p0=[0,0,0],p1=[0,2,0],p2=[0,2,2],q0=[-.25,0,0],q1=[-.25,2,0],q2=[-.25,2,2];
    const tri=[p0,p1,p2,q0,q2,q1,p0,q0,q1,p0,q1,p1,p1,q1,q2,p1,q2,p2,p2,q2,q0,p2,q0,p0];
    const verts=new Float32Array(tri.length*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
    tri.forEach((v,i)=>{const off=i*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;verts.set(v,off);verts.set([i%3===1?1:0,i%3===2?1:0],off+10);verts.set([1,1,1,1],off+14);});
    const canonical=encodeWebCanonicalGeometryV1([{materialId:0,vertices:verts,indices:Uint32Array.from(tri,(_,i)=>i),generateNormals:true,meshletFlags:WEB_GEOMETRY_MESHLET_OPAQUE,
      attributeMask:WEB_GEOMETRY_ATTRIBUTE_POSITION|WEB_GEOMETRY_ATTRIBUTE_UV0|WEB_GEOMETRY_ATTRIBUTE_COLOR}]);
    const cooker=await createDefaultWebGeometryCookerModule();
    const cooked=await cookWasmGeometryProductRevisionV1(cooker,canonical,encodeWebGeometryCookRecipeV1(),{
      producerId:"transport-secondary-source-solid",producerVersion:"1",revision:1,sourceIdentityKind:"content-sha256",sourceIdentityHash:new Uint8Array(32).fill(0x74),maxDecodedProductBytes:8*1024*1024});
    const loaded=await products.load({descriptor:cooked.product,readPage:cooked.readPage.bind(cooked),release:cooked.release.bind(cooked)});
    lease=loaded.residency.retainQueryGeometry(undefined,4*1024*1024);
    const flags=GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.DoubleSided,glassFlags=flags|GPU_INSTANCE_FLAGS.Transparent;
    const instances=new Uint8Array(2*GPU_INSTANCE_RECORD_STRIDE);
    for(let i=0;i<2;i++){
      const y=i*4,matrix=Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,0,y,0,1);
      const packed=packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,
        instanceLifetimeGeneration:1,materialHandle:i,flags:i?flags:glassFlags,debugId:i+1,boundsSphere:[-.125,1,1,1.5],boundsMin:[-.25,0,0],boundsMax:[0,2,2],
        currentObjectToWorld:matrix,previousObjectToWorld:matrix});instances.set(packed,i*GPU_INSTANCE_RECORD_STRIDE);
    }
    const source={sourceSnapshot:make("closed actual source",instances.byteLength,rw,instances),count:2,records:make("actual transforms",256),bounds:make("actual bounds",64),
      geometryKeys:Uint32Array.of(lease.productTableSlot,lease.productGeneration,lease.assetReferenceBegin,lease.productTableSlot,lease.productGeneration,lease.assetReferenceBegin),
      instanceFlags:Uint32Array.of(glassFlags,flags),physicalSlots:Uint32Array.of(0,1)};
    const lineage=make("lineage",32,rw,Uint32Array.of(1,1,0,1,2,1,0,1));
    const tp=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:geometryQueryTransformsWgsl()}),entryPoint:"main"}});
    const tg=device.createBindGroup({layout:tp.getBindGroupLayout(0),entries:[source.sourceSnapshot,lineage,source.records,source.bounds].map((buffer,binding)=>({binding,resource:{buffer}}))});
    query=await GiSceneQuery.create(device,source,[lease],8*1024*1024,undefined,undefined,true,true,undefined,"actual closed secondary source",true);
    const n=3,rayData=new ArrayBuffer(n*GI_SCENE_RAY_BYTES),rf=new Float32Array(rayData),ru=new Uint32Array(rayData);
    [[5,1.5,.8],[-.01,1.5,.8],[5,5.5,.8]].forEach((o,i)=>{const s=i*GI_SCENE_RAY_BYTES/4;rf.set([...o,.001,-1,0,0,8],s);ru[s+9]=9;rf[s+10]=.001;});
    const rays=make("real current boundary rays",rayData.byteLength,rw,rayData),hits=make("real entry/exit hits",n*GI_SCENE_HIT_BYTES);
    const glass=new StandardMaterial();glass.diffuse_color.set(.94,.98,.97,1);glass.metallic_factor=0;glass.roughness_factor=.018;
    glass.transmission_factor=.93;glass.ior_factor=1.52;glass.thickness_factor=.04;glass.attenuation_color.set(.88,.96,.94);glass.attenuation_distance=1.8;
    const coat=new StandardMaterial();coat.metallic_factor=.37;coat.roughness_factor=.23;coat.clearcoat_factor=.72;coat.clearcoat_roughness_factor=.19;
    coat.coat_tint.set(.82,.91,.87);coat.coat_ior_factor=1.56;coat.coat_darkening_factor=.8;coat.anisotropy_strength=.63;coat.anisotropy_rotation=.125;coat.f82_tint.set(.8,.9,.7);
    const delta=new StandardMaterial();delta.diffuse_color.set(1,1,1,1);delta.roughness_factor=0;delta.transmission_factor=1;delta.ior_factor=1.45;configureAuthoredDeltaGlass(delta);
    const dispersed=new StandardMaterial();dispersed.transmission_factor=.93;dispersed.roughness_factor=.018;dispersed.ior_factor=1.52;dispersed.thickness_factor=.04;dispersed.dispersion_factor=.6;
    const wax=new StandardMaterial();wax.diffuse_color.set(.73,.81,.91,1);wax.metallic_factor=0;wax.roughness_factor=.35;
    wax.transmission_factor=.55;wax.ior_factor=1.44;wax.thickness_factor=0;wax.clearcoat_factor=.25;wax.clearcoat_roughness_factor=.1;
    wax.coat_ior_factor=1.5;wax.coat_darkening_factor=0;wax.coat_tint.set(1,1,1);
    const mk=(mat,slot,exact,isGlass)=>{
      const graph=compileCanonicalMaterial(mat).appearance;
      const source={graph,bindingSet:{id:1,generation:1,bankDescriptors:[],textureBanks:[]},textureRoutingRefs:new Map(),textureMipRanges:new Map(),texturePublications:new Map(),obtainSampler:()=>{throw Error("analytic material no sampler");},group:1};
      const r=giResolveHitMaterialBindings(source,false,exact,false,undefined,exact&&isGlass);
      assert.equal(r.ok,true,JSON.stringify(r));
      const program=r.material.program,sourceWords=program.constants.length+2+Math.max(1,program.inputCount)*4;
      const constants=new Float32Array(sourceWords+(program.secondaryDielectric?8:0));constants.set(program.constants);
      if(program.secondaryDielectric){const medium=materialOpticalMedium(mat);constants.set(giSecondaryOpticsWords({
        sigmaA:medium.absorptionSigmaA,ior:medium.ior,minSlabThicknessM:medium.thicknessFactor,transmission:mat.transmission_factor,dispersion:medium.dispersion},mat.appearance_definition===undefined),sourceWords);}
      return {slot,bindingSet:1,material:r.material,materialConstants:constants,coverage:null,coverageConstants:null,emissionBound:0};
    };
    const legacy=[{slot:0,bindingSet:1,material:null,materialConstants:null,coverage:null,coverageConstants:null,emissionBound:0,unresolvedReason:4},mk(coat,1,false,false)];
    const cases=[["rough solid",glass,6],["authored delta",delta,7],["unsupported dispersion",dispersed,0],["standard thin coated wax",wax,6]];
    // The gated queue contract specifically requires two actual distinct
    // physical evaluator routes. Production now exactly links this pair
    // into one direct route, which does not allocate/use a route queue.
    // Retain the old legal route ABBA control only for this owner; all
    // other cases including the new coated source use actual default.
    for(let j=0;j<cases.length;j++){
      const [,m]=cases[j];let owner;
      if(j===0)armCaptureOverrides(["revert.transport-linked-secondary-routes"]);
      try{owner=await GiSceneMaterials.create(device,{publication:{materialSlotCount:2},valid:true,release(){},releaseAfter:()=>Promise.resolve()},legacy,n,4*1024*1024,undefined,false,[mk(m,0,true,true),mk(coat,1,true,false)]);}
      finally{if(j===0)clearCaptureOverrides();}
      owners.push(owner);assert.equal(owner.secondaryExact,true,owner.secondaryUnavailableReason??"exact profile missing");assert.equal(owner.secondaryExtended,true);assert.equal(owner.secondaryDielectric,true);assert.equal(owner.secondaryRecordBytes,192);
      if(j===0)assert.equal(owner.secondaryRouteCount,2,"actual gated queue fixture must have two physical routes");
    }
    const neutral=mk(new StandardMaterial(),1,true,false);assert.notEqual(neutral.material.program.secondaryExtended,true,"neutral source must not admit an extension");
    // Production publication order matters: the first linked evaluator
    // has neither dielectric nor extension; the second is actual solid
    // glass. The linked route must retain the union of physical profiles.
    const reverseSources=[neutral,mk(glass,0,true,true)],reverseLegacy=[mk(new StandardMaterial(),1,false,false),legacy[0]];
    const sourceLease=()=>({publication:{materialSlotCount:2},valid:true,release(){},releaseAfter:()=>Promise.resolve()});
    let reverseOld,reverseNew;
    armCaptureOverrides(["revert.transport-linked-secondary-routes"]);
    try{reverseOld=await GiSceneMaterials.create(device,sourceLease(),reverseLegacy,n,4*1024*1024,undefined,false,reverseSources);owners.push(reverseOld);}finally{clearCaptureOverrides();}
    reverseNew=await GiSceneMaterials.create(device,sourceLease(),reverseLegacy,n,4*1024*1024,undefined,false,reverseSources);owners.push(reverseNew);
    assert.equal(reverseOld.secondaryRouteCount,2);assert.equal(reverseNew.secondaryRouteCount,1,"actual first ordinary + second solid linked");
    for(const o of [reverseOld,reverseNew]){assert.equal(o.secondaryExact,true);assert.equal(o.secondaryExtended,true,"actual linked extension member");assert.equal(o.secondaryDielectric,true,"actual linked solid member");assert.equal(o.secondaryRecordBytes,192,"actual full optical tail bound");}
    const reverseOut=[make("actual reverse separate source",n*reverseOld.secondaryRecordBytes),make("actual reverse linked source",n*reverseNew.secondaryRecordBytes)];
    const reverseRead=reverseOut.map((b,i)=>make("read actual reverse source "+i,b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ));
    // Exercise the same actual shared medium initialization layout selected
    // by the published owner. Current conservative source box is from
    // the real fixture geometry (not a fake camera containment answer).
    const mediumPathBytes=giForwardPathBytes(reverseNew.secondaryDielectric,false);
    assert.equal(mediumPathBytes,64+GI_SECONDARY_MEDIUM_BYTES);
    const mp=make("actual linked source packed paths",giForwardPathArenaBytes(n,true,false)),mpRead=make("actual linked medium path read",mp.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
    device.queue.writeBuffer(mp,0,Uint32Array.of(n,2,0,1+n*13));
    const mediumInput=make("no supplied exact medium",GI_SECONDARY_MEDIUM_BYTES);
    const mediumOrigins=make("actual physical original ray origins",n*16,rw,Float32Array.of(5,1.5,.8,1,-.01,1.5,.8,1,5,5.5,.8,1));
    const mediumBoundsData=new Float32Array(12);new Uint32Array(mediumBoundsData.buffer).set([1,1,7,0]);mediumBoundsData.set([-.25,0,0,0,0,2,2,0],4);
    const mediumBounds=make("actual packed current solid containment bound",48,rw,mediumBoundsData);
    const mediumArgs=make("actual current material paths count",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(1,1,1,n));
    const mediumWave=make("actual current lease and paths",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(1,n,7,0));
    const mediumPSO=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:giSecondaryMediumInitWgsl(false)}),entryPoint:"main"}});
    const mediumGroup=device.createBindGroup({layout:mediumPSO.getBindGroupLayout(0),entries:[mp,mediumInput,mediumOrigins,mediumBounds,mediumArgs,mediumWave].map((buffer,binding)=>({binding,resource:{buffer}}))});
    const outputs=cases.map(([name])=>make(name,n*192)),status=make("actual route qualification",n*GI_SCENE_MATERIAL_BYTES),
      reads=outputs.map((b,i)=>make("read exact source "+i,b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ)),rawHit=make("read actual boundary",hits.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
    // Exercise actual produced count/gate on the two real dielectric/coat routes.
    const arena=make("real source gate demand",32,rw,Uint32Array.of(n,0,0,0,n,0,0,0));
    const posWave=make("all source rows",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(0,n,0,0));
    const zeroWave=make("no source rows",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(n,n,0,0));
    const args=make("actual material gate args",48,rw|GPUBufferUsage.INDIRECT);
    const gp=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:GI_FORWARD_PREPARE_WGSL}),entryPoint:"main"}});
    const prepGroups=[zeroWave,posWave].map(wave=>device.createBindGroup({layout:gp.getBindGroupLayout(0),entries:[arena,args,wave].map((buffer,binding)=>({binding,resource:{buffer}}))}));
    const gateOut=make("actual gated source rows",outputs[0].size);
    const gateStatus=make("actual gated route status",status.size);
    const sentinel=new Uint32Array(gateOut.size/4).fill(0x3eaaaaab);
    device.queue.writeBuffer(gateOut,0,sentinel);
    const gateReads=[0,1,2].map(i=>make("actual gated output "+i,gateOut.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ));
    const fanoutOut=make("actual direct member source rows",gateOut.size),fanoutStatus=make("actual direct member status",status.size);
    device.queue.writeBuffer(fanoutOut,0,sentinel);
    const fanoutReads=[0,1,2].map(i=>make("actual direct member output "+i,gateOut.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ));
    // Prefill rejected output to ensure actual classification clears stale
    // qualification before its evaluator fails closed.
    device.queue.writeBuffer(outputs[2],0,new Float32Array(outputs[2].size/4).fill(1));
    const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    try{
      const pass=cmd.gpu_encoder.beginComputePass();pass.setPipeline(tp);pass.setBindGroup(0,tg);pass.dispatchWorkgroups(1);pass.end();
      query.encode(cmd,rays,hits,n);
      for(let i=0;i<cases.length;i++){owners[i].encode(cmd,hits,status,false,undefined,n,undefined,undefined,0,324,"Transport physical source",undefined,0,0,undefined,0,false,outputs[i]);cmd.copyBufferToBuffer(outputs[i],0,reads[i],0,outputs[i].size);}
      for(let i=0;i<2;i++){const o=i===0?reverseOld:reverseNew;o.encode(cmd,hits,status,false,undefined,n,undefined,undefined,0,324,"Transport actual reverse linked member profile",undefined,0,0,undefined,0,false,reverseOut[i]);cmd.copyBufferToBuffer(reverseOut[i],0,reverseRead[i],0,reverseOut[i].size);}
      const mediumPass=cmd.gpu_encoder.beginComputePass();mediumPass.setPipeline(mediumPSO);mediumPass.setBindGroup(0,mediumGroup);mediumPass.dispatchWorkgroups(1);mediumPass.end();cmd.copyBufferToBuffer(mp,0,mpRead,0,mp.size);
      // Prior ungated positive left old route counters/indirect args. Actual
      // produced zero, positive, zero must not replay stale route work.
      // Retain the original real queue control; compare the exact same
      // production rays and material owner against the no-scatter route.
      armCaptureOverrides(["revert.transport-secondary-fanout"]);
      try{for(let i=0;i<3;i++){
        const gate=cmd.gpu_encoder.beginComputePass();gate.setPipeline(gp);gate.setBindGroup(0,prepGroups[i===1?1:0]);gate.dispatchWorkgroups(1);gate.end();
        owners[0].encode(cmd,hits,gateStatus,false,undefined,n,undefined,args,0,324,"Transport actual gated material",undefined,0,0,args,32,false,gateOut);
        cmd.copyBufferToBuffer(gateOut,0,gateReads[i],0,gateOut.size);
      }}finally{clearCaptureOverrides();}
      for(let i=0;i<3;i++){
        const gate=cmd.gpu_encoder.beginComputePass();gate.setPipeline(gp);gate.setBindGroup(0,prepGroups[i===1?1:0]);gate.dispatchWorkgroups(1);gate.end();
        owners[0].encode(cmd,hits,fanoutStatus,false,undefined,n,undefined,args,0,324,"Transport actual exclusive member",undefined,0,0,args,32,false,fanoutOut);
        cmd.copyBufferToBuffer(fanoutOut,0,fanoutReads[i],0,fanoutOut.size);
      }
      cmd.copyBufferToBuffer(hits,0,rawHit,0,hits.size);cmd.finish();await cmd.gpuDone;
    }finally{if(!cmd.closed)cmd.abort();}
    const hRaw=await read(rawHit),hf=new Float32Array(hRaw),hu=new Uint32Array(hRaw),hs=GI_SCENE_HIT_BYTES/4;
    for(let i=0;i<n;i++){
      const raw=JSON.stringify({lane:i,identity:Array.from(hu.slice(i*hs,i*hs+4)),geometry:Array.from(hu.slice(i*hs+4,i*hs+8)),surface:Array.from(hf.slice(i*hs+8,i*hs+12))});
      assert.equal(hu[i*hs],1,"real current boundary/source hit "+raw);
      assert.equal(hu[i*hs+2],i===2?1:0,"actual material slot "+raw);
    }
    assert.equal(hu[1],hu[hs+1],"real entry and exit same medium instance");
    assert.equal(hf[11],1);assert.equal(hf[hs+11],0);near(hf[8],5,"actual entry");near(hf[hs+8],.24,"actual geometric exit distance differs from .04 source hint");
    const gateReceipt=owners[0].lastBindGroupReceipt.secondary;
    assert.equal(gateReceipt.gatedStandaloneCalls,3);assert.equal(gateReceipt.gateInitialResets,1);
    assert.equal(gateReceipt.gatedFinalizeDispatches,3);assert.equal(gateReceipt.gatedFinalResets,3);
    assert.equal(gateReceipt.nativePasses,8,"two original ungated passes plus three gated queue and three direct member passes");
    assert.equal(gateReceipt.secondaryFanoutCalls,3);assert.equal(gateReceipt.secondaryFanoutDispatches,6);assert.equal(gateReceipt.secondaryFanoutAvoidedDispatches,12);
    const reference=Array.from(new Uint32Array(await read(reads[0])));
    assert.deepEqual(Array.from(new Uint32Array(await read(gateReads[0]))),Array.from(sentinel),"actual zero after ungated must not replay stale route");
    assert.deepEqual(Array.from(new Uint32Array(await read(gateReads[1]))),reference,"actual positive gated source equals independent real ungated");
    assert.deepEqual(Array.from(new Uint32Array(await read(gateReads[2]))),reference,"actual later zero preserves previous output");
    for(let i=0;i<3;i++)assert.deepEqual(new Uint32Array(await read(fanoutReads[i])),new Uint32Array(await read(gateReads[i])),"exclusive material member equals queue on same real zero/positive/zero geometry "+i);
    const reverseA=new Uint32Array(await read(reverseRead[0])),reverseB=new Uint32Array(await read(reverseRead[1])),reverseF=new Float32Array(reverseB.buffer);
    assert.deepEqual(reverseB,reverseA,"actual full linked source sidecar and optical tail bitwise");
    assert.deepEqual([reverseB[15],reverseB[39],reverseB[63]],[6,6,0],"actual solid entry/exit plus ordinary member");
    near(reverseF[n*24+3],glass.transmission_factor,"actual linked source transmission");near(reverseF[n*24+7],glass.ior_factor,"actual linked source IOR");near(reverseF[n*24+8],glass.thickness_factor,"actual linked source thickness");
    const packed=new Uint32Array(await read(mpRead)),stride=mediumPathBytes/4;
    const boundStates=[0,1,2].map(i=>Array.from(packed.slice(4+n*16+i*4,4+n*16+i*4+4)));
    assert.deepEqual(boundStates[0],[0,7,1,0x3f800000],"actual outside current source vacuum");
    assert.deepEqual(boundStates[1],[0,0,0,0],"actual inside conservative source cannot manufacture medium");
    assert.deepEqual(boundStates[2],[0,7,1,0x3f800000],"actual ordinary exterior vacuum");
    const reverseProfile={before:reverseOld.secondaryRouteCount,after:reverseNew.secondaryRouteCount,dielectric:reverseNew.secondaryDielectric,extended:reverseNew.secondaryExtended,recordBytes:reverseNew.secondaryRecordBytes,mediumPathBytes,boundStates,bitwise:true};
    const rows=[];
    for(let j=0;j<cases.length;j++){
      const [name,mat,kind]=cases[j],raw=await read(reads[j]),f=new Float32Array(raw),u=new Uint32Array(raw);
      for(let i=0;i<2;i++){const a=i*24,t=(n+i)*24;
        assert.equal(f[a+23],kind?1:0,name+" actual qualification");
        if(kind){assert.equal(u[a+15],kind);near(f[t+3],mat.transmission_factor,"actual transmission");near(f[t+7],mat.ior_factor,"actual IOR");
          near(f[t+8],mat.thickness_factor,"actual source hint");assert.equal(f[t+10],Number(mat===wax),"actual source thin versus solid/authored interface");
          if(mat===wax){near(f[t+15],.25,"actual thin coat weight");near(f[t+19],.1,"actual thin coat roughness");near(Math.hypot(...f.slice(t+12,t+15)),1,"actual thin coat normal");}
          near(f[a+11],mat.roughness_factor,"actual roughness");const expected=[mat.diffuse_color.r,mat.diffuse_color.g,mat.diffuse_color.b];
          expected.forEach((v,k)=>{near(f[t+k],v,"authored source RGB");near(f[a+k],v*(1-mat.transmission_factor),"nontransmitted actual closure");});
          const expectedSigma=[mat.attenuation_color.r,mat.attenuation_color.g,mat.attenuation_color.b].map(v=>Number.isFinite(mat.attenuation_distance)?-Math.log(v)/mat.attenuation_distance:0);
          expectedSigma.forEach((v,k)=>near(f[t+4+k],v,"actual Beer source coefficient"));
        }
      }
      const a=2*24,t=(n+2)*24;assert.equal(f[a+23],1);assert.equal(u[a+15],5);
      near(f[t+3],.72,"coat");near(f[t+7],.19,"coat roughness");near(f[t+11],.63,"anisotropy");near(f[t+15],1.56,"coat IOR");near(f[t+16],.8,"coat darkening");
      [.82,.91,.87].forEach((v,k)=>near(f[t+4+k],v,"coat tint"));[.8,.9,.7].forEach((v,k)=>near(f[t+12+k],v,"F82"));
      near(f[a+11],Math.pow(.23**4+2*.72*.19**4,.25),"actual layered roughness");
      rows.push({name,status:f[23],kind:u[15],extendedKind:u[a+15],front:hf[11],exit:hf[hs+11],actualSegment:.25,sourceHint:f[n*24+8]});
    }

    // The exact produced material is fed into the same numerical evaluator
    // that both physical NEE and continuation actually invoke. No authored
    // values reconstructed via packed/shader defaults.
    const coatCode=`
    ${GI_SCENE_RAY_WGSL}
    ${GI_SECONDARY_MATERIAL_WGSL}
    ${GI_SECONDARY_NUMERIC_WGSL}
    ${GI_SECONDARY_BRDF_WGSL}
    ${GI_DIELECTRIC_TRANSPORT_WGSL}
    @group(0) @binding(0) var<storage,read> materials:array<GiSecondaryMaterial>;
    @group(0) @binding(1) var<storage,read_write> output:array<vec4f>;
    @compute @workgroup_size(64)
    fn main(@builtin(global_invocation_id) id:vec3u){
      let i=id.x;if i>=1024u{return;}
      let base=materials[0];let tail=materials[3];let n=base.normal.xyz;
      let cn=tail.glossy.xyz;let basis=fgi_basis(n);
      let v=normalize(n*0.8+basis[0]*0.6);
      let g=SurfaceGeometry(n,n,vec3f(0),v);
      let eta=tail.specular.w;let w=dielectric_coat_weight(tail,v);
      var l=normalize(n*0.8-basis[0]*0.6);
      if i==1u{l=normalize(n*0.6+basis[1]*0.8);}
      if i==2u{l=normalize(-n*0.8-basis[0]*0.6);}
      if i<3u{
        let b=dielectric_base_eval(base,tail,g,l,1.0,eta,true,true);
        let c=dielectric_coat_eval(tail,g,l);
        let e=dielectric_eval(base,tail,g,l,1.0,eta,true,true);
        output[i*4u]=vec4f(b.value,b.pdf);output[i*4u+1u]=vec4f(c.value,c.pdf);
        output[i*4u+2u]=vec4f(e.value,e.pdf);output[i*4u+3u]=vec4f(w,f32(e.valid),dot(cn,v),dot(cn,l));
      }else{
        let seed=i*0x9e3779b9u;
        let q=dielectric_sample(base,tail,g,1.0,eta,seed,true,true);
        let e=dielectric_eval(base,tail,g,q.direction,1.0,eta,true,true);
        output[i*4u]=vec4f(q.weight,q.pdf);output[i*4u+1u]=vec4f(e.value,e.pdf);
        output[i*4u+2u]=vec4f(q.direction,f32(q.valid));
        output[i*4u+3u]=vec4f(f32(q.transmitted),f32(q.changesMedium),f32(q.delta),f32(fgi_rand(seed^0x72d19fa3u)<clamp(w,0.0625,0.9375)));
      }
    }`;
    const coatPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:coatCode}),entryPoint:"main"}});
    const coatOutput=make("actual thin coat numerical proof",1024*64),coatRead=make("actual thin coat proof read",coatOutput.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
    const coatGroup=device.createBindGroup({layout:coatPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:outputs[3]}},{binding:1,resource:{buffer:coatOutput}}]});
    const coatCmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    try{const pass=coatCmd.gpu_encoder.beginComputePass();pass.setPipeline(coatPipeline);pass.setBindGroup(0,coatGroup);pass.dispatchWorkgroups(16);pass.end();
      coatCmd.copyBufferToBuffer(coatOutput,0,coatRead,0,coatOutput.size);coatCmd.finish();await coatCmd.gpuDone;
    }finally{if(!coatCmd.closed)coatCmd.abort();}
    const f=new Float32Array(await read(coatRead)),compare=(x,y,label)=>assert.ok(Number.isFinite(x)&&Math.abs(x-y)<=2e-3*Math.max(1,Math.abs(y)),label+" "+x+" vs "+y);
    const expectedWeight=.25*(.04+.96*.2**5),pc=Math.max(.0625,expectedWeight);
    for(let i=0;i<3;i++){const o=i*16;compare(f[o+12],expectedWeight,"independent glTF macro Fresnel");assert.equal(f[o+13],1);
      for(let k=0;k<3;k++)compare(f[o+8+k],(1-expectedWeight)*f[o+k]+expectedWeight*f[o+4+k],"actual independently weighted source value");
      compare(f[o+11],(1-pc)*f[o+3]+pc*f[o+7],"actual joint probability");
      if(i===2){assert.equal(f[o+4],0);assert.equal(f[o+7],0);assert.ok(f[o+8]>0,"true coated thin transmission must survive");}
    }
    // row0 is exact mirror of outgoing about normal, h=N. CPU closed-form
    // GGX at alpha=.01, nv=nl=.8, exact correlated Smith.
    const a=.1*.1,lambda=(c)=>(Math.sqrt(1+a*a*(1-c*c)/(c*c))-1)/2;
    const D=1/(Math.PI*a*a),G=1/(1+2*lambda(.8));
    compare(f[4],D*G/(4*.8),"independent top projected GGX");
    compare(f[7],D/(4*.8),"independent top solid-angle PDF");
    let coatDraws=0,baseDraws=0,transmitted=0,front=0,nullEvents=0;
    for(let i=3;i<1024;i++){const o=i*16;assert.equal(f[o+11],1,"actual sample qualification");
      assert.equal(f[o+13],0,"thin coat never mutates medium");assert.equal(f[o+14],0,"rough source not delta");
      if(f[o+15])coatDraws++;else baseDraws++;
      if(!f[o+3]){nullEvents++;continue;}
      compare(f[o+3],f[o+7],"actual complete sampled PDF");for(let k=0;k<3;k++)compare(f[o+k]*f[o+3],f[o+4+k],"actual sample/eval energy");
      if(f[o+12])transmitted++;else front++;
    }
    assert.ok(coatDraws>0&&baseDraws>0&&transmitted>0&&front>0,"both actual proposal families and hemispheres");
    return {status:"PASS",scope:"actual closed source geometry entry/exit; actual source-material resolver and optional sidecar; layered coat/aniso and pure/rough dielectric, unsupported dispersion negative; actual zero-positive-zero material gate; declared thin glTF coat full joint sample/eval",rows,gateReceipt,reverseProfile,thinCoatProof:{expectedWeight,coatDraws,baseDraws,transmitted,front,nullEvents}};

  }finally{for(const o of owners)o.destroy();query?.destroy();lease?.release();for(const b of buffers)b.destroy();products.destroy();graphics.destroy();}
}
