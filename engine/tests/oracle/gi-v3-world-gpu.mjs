import assert from "node:assert/strict";
import { bppGiApertureFixture } from "../helpers/bpp-gi-aperture-fixture.mjs";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { createDefaultWebGeometryCookerModule, encodeWebCanonicalGeometryV1, encodeWebGeometryCookRecipeV1 } from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { GiBrickPoolSnapshot } from "../../.test-dist/render/gi/v3/GiBrickPool.js";
import { GiWorld } from "../../.test-dist/render/gi/v3/GiWorld.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { GPULightCollection } from "../../.test-dist/gpu/LightDatabase.js";
import { SceneLights } from "../../.test-dist/scene/Scene.js";

export async function runGiV3WorldGpu(device) {
  const graphics = new GraphicsContext(device);
  const accounting = new ResourceAccounting();
  const products = new GeometryProductMultiRuntimeV1(device);
  const buffers = [], snapshots = [], sources = [];
  let releaseAssets, product, command, worldOwner;
  const material = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  buffers.push(material);
  device.queue.writeBuffer(material, 0, new Uint32Array([0, 0, 0, 1]));
  let materialRetains = 0;
  const retainMaterial = () => {
    materialRetains++;
    let released = false;
    return { valid: true, isCurrent: () => true, release() { if (!released) { released = true; materialRetains--; } } };
  };
  const read = async (buffer) => {
    const staging = device.createBuffer({ size: buffer.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, 0, staging, 0, buffer.size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const data = new Uint32Array(staging.getMappedRange()).slice();
    staging.unmap(); staging.destroy();
    return data;
  };
  try {
    const module = await createDefaultWebGeometryCookerModule();
    const revision = await cookWasmGeometryProductRevisionV1(module,
      encodeWebCanonicalGeometryV1([bppGiApertureFixture()]), encodeWebGeometryCookRecipeV1(), {
        producerId: "gi-v3-m1", producerVersion: "1", revision: 0,
        sourceIdentityKind: "content-sha256", sourceIdentityHash: new Uint8Array(32),
        maxDecodedProductBytes: 64 * 1024 ** 2
      });
    product = await products.load({ descriptor: revision.product, readPage: (page) => revision.readPage(page), release: () => revision.release() });
    releaseAssets = await product.residency.retainAssets([0], undefined, true);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const handle = graphics.gpu_scene.instantiate({
      count: 2, geometryHandles: [],
      virtualGeometry: { productTableSlot: product.productTableSlot, productGeneration: product.productGeneration, assetCount: 1 },
      geometryIndices: new Uint32Array([product.assetReferenceBegin, product.assetReferenceBegin]),
      materialHandles: new Uint32Array([0, 99]),
      currentTransforms: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1,
        1,0,0,0, 0,1,0,0, 0,0,1,0, 100,0,0,1]),
      flags: new Uint32Array([147,147]),
      boundsSpheres: new Float32Array([0,0,0,2, 0,0,0,2]),
      boundsMin: new Float32Array([-1,-1,0, -1,-1,0]),
      boundsMax: new Float32Array([1,1,.02, 1,1,.02])
    }, command);
    command.finish(); await command.gpuDone;
    const bricks = [
      { key:"0/0/0/0", level:0, coord:[0,0,0], bounds:{ min:[-.5,-.5,-.1], max:[.5,.5,.1] } },
      { key:"0/9/0/0", level:0, coord:[9,0,0], bounds:{ min:[20,20,20], max:[21,21,21] } },
      { key:"0/100/0/0", level:0, coord:[100,0,0], bounds:{ min:[99,-.5,-.1], max:[101,.5,.1] } }
    ];
    for (let i=3;i<259;i++) {
      bricks.push({ key:`0/${100+i}/0/0`,level:0,coord:[100+i,0,0],bounds:{min:[200+i,20,20],max:[201+i,21,21]} });
    }
    let previous;
    let previousSlotGeneration;
    for (const [name, refCapacity, empty, abort, physical=8] of [
      ["full",1024,false,false], ["unrelated-page",1024,false,false], ["local-page",1024,false,false], ["overflow",1,false,false], ["slots-full",1024,false,false,1], ["missing",1024,true,false],
      ["abort",1024,false,true], ["retry",1024,false,false]
    ]) {
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const source = new GeometryQueryInstanceSnapshot(device, graphics.gpu_scene, handle, accounting, command);
      sources.push(source);
      const cut = empty ? geometryQueryCut(product.descriptor,[{active:false,domain:null,maximumError:0}]) : geometryQueryCut(product.descriptor);
      const lease = product.residency.retainQueryGeometry(command, undefined, cut);
      const testedBricks = name==="slots-full" ? bricks.map((brick,index)=>index===3?{...brick,bounds:bricks[0].bounds}:brick) : bricks;
      const snapshot = await GiBrickPoolSnapshot.create({ device, generation:snapshots.length+1, bricks:testedBricks,
        source, leases:[lease],
        missingCoverage:name==="unrelated-page"||name==="local-page"?[{identity:[product.productTableSlot,product.productGeneration,product.assetReferenceBegin,0],
          min:name==="local-page"?[-1,-1,-1]:[20,20,20],max:name==="local-page"?[1,1,1]:[21,21,21]}]:[],materialDirectory:material, materialRevision:1, sourceSignature:empty?"missing":"full",
        referenceCapacity:refCapacity, physicalCapacity:physical, maximumBytes:16*1024**2,
        previous, materialLease:retainMaterial(), accounting });
      snapshots.push(snapshot);
      snapshot.encode(command);
      if (abort) {
        command.abort(new Error("M1 deliberate pre-submit abort"));
        await snapshot.retire();
        continue;
      }
      command.finish(); await command.gpuDone;
      const rows = await read(snapshot.rows), control = await read(snapshot.control);
      if (name === "overflow" || name === "slots-full") {
        assert.notEqual(control[0],0,"whole capacity rejected");
        assert.equal(control[4],0,"rejected candidate cannot publish any assignment");
        assert.equal(rows[3],4); assert.equal(rows[11],4); assert.equal(rows[19],4);
      } else if(name==="local-page") {
        assert.equal(rows[3],0,"missing page intersects only its conservative group domain");
        assert.ok(rows[0]&16);assert.equal(rows[11],1);
      } else if (empty) {
        assert.equal(rows[3],0,"missing source is unknown");
        assert.equal(rows[11],1,"unrelated source omission does not contaminate empty brick");
      } else {
        assert.equal(control[0],0);
        assert.equal(control[4],snapshot.generation,"complete GPU publication marker");
        assert.ok(control[6]<=8,"pending build batch stays bounded");
        assert.equal(rows[3],2,"complete real Product cluster assignment");
        assert.equal(rows[11],1,"known-empty without physical slot");
        assert.equal(rows[12],0xffffffff);
        assert.equal(rows[19],0,"bad material only affects intersecting brick");
        assert.ok(rows[1]>0); assert.equal(rows[16]&4,4);
        const refs=await read(snapshot.references);
        for(let i=0;i<rows[1];i++) { assert.equal(refs[i*4],0); assert.equal(refs[i*4+2],snapshot.generation); }
        if (name === "retry") {
          assert.equal(rows[5],previousSlotGeneration,"unchanged source keeps original slot generation across multiple snapshots");
          assert.equal(rows[6],1,"unconsumed M2 dirty backlog survives slot reuse");
        }
        previous=snapshot;
        previousSlotGeneration=rows[5];
      }
    }
    // Material-only edits retain geometry generation while requesting attributes.
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    const attributeSource=new GeometryQueryInstanceSnapshot(device,graphics.gpu_scene,handle,accounting,command);sources.push(attributeSource);
    command.uploadRegions([{destination:previous.rows,destinationOffset:24,bytes:new Uint8Array(new Uint32Array([0]).buffer)}]);
    const attributeOnly=await GiBrickPoolSnapshot.create({device,generation:17,bricks,source:attributeSource,
      leases:[product.residency.retainQueryGeometry(command,undefined,geometryQueryCut(product.descriptor))],materialDirectory:material,
      materialRevision:2,coverageRevision:1,sourceSignature:"full",referenceCapacity:1024,physicalCapacity:8,maximumBytes:16*1024**2,
      previous,materialLease:retainMaterial(),accounting});snapshots.push(attributeOnly);
    attributeOnly.encode(command);command.finish();await command.gpuDone;
    const attributeRows=await read(attributeOnly.rows);
    assert.equal(attributeRows[5],previousSlotGeneration,"rho/Le-only edit preserves geometry generation");
    assert.equal(attributeRows[6],2,"rho/Le-only edit sets attributes dirty without geometry dirty");
    // Nonzero counts on both sides of every scan boundary, independent total.
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    const denseSource=new GeometryQueryInstanceSnapshot(device,graphics.gpu_scene,handle,accounting,command);
    sources.push(denseSource);
    const denseCut=geometryQueryCut(product.descriptor);
    const dense=await GiBrickPoolSnapshot.create({device,generation:18,
      bricks:bricks.map(brick=>({...brick,bounds:bricks[0].bounds})),source:denseSource,
      leases:[product.residency.retainQueryGeometry(command,undefined,denseCut)],materialDirectory:material,
      materialRevision:1,sourceSignature:"dense",referenceCapacity:65536,physicalCapacity:512,pendingCapacity:2,
      maximumBytes:16*1024**2,materialLease:retainMaterial(),accounting});
    snapshots.push(dense);dense.encode(command);command.finish();await command.gpuDone;
    const denseRows=await read(dense.rows),denseControl=await read(dense.control);
    assert.equal(denseControl[0],0);assert.equal(denseControl[1],denseCut.clusters.length*259);
    assert.equal(denseControl[2],259);assert.equal(denseControl[5],259);assert.equal(denseControl[6],2);
    for(let i=0;i<259;i++) {
      assert.equal(denseRows[i*8+1],denseCut.clusters.length);
      assert.equal(denseRows[i*8+2],i*denseCut.clusters.length);
      assert.equal(denseRows[i*8+3],2);assert.equal(denseRows[i*8+4],i);
    }
    // Move a real rigid instance: both its previous and new AABB become dirty.
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    graphics.gpu_scene.patch(handle,{frameId:17,transforms:{indices:new Uint32Array([0]),
      transforms:new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 20.5,20.5,20.5,1])}},command);
    const movedSource=new GeometryQueryInstanceSnapshot(device,graphics.gpu_scene,handle,accounting,command);
    sources.push(movedSource);
    const moved=await GiBrickPoolSnapshot.create({device,generation:20,bricks,source:movedSource,
      leases:[product.residency.retainQueryGeometry(command,undefined,geometryQueryCut(product.descriptor))],
      materialDirectory:material,materialRevision:1,sourceSignature:"full",referenceCapacity:1024,physicalCapacity:8,
      maximumBytes:16*1024**2,previous,materialLease:retainMaterial(),accounting});
    snapshots.push(moved);moved.encode(command);command.finish();await command.gpuDone;
    const movedRows=await read(moved.rows);
    assert.equal(movedRows[6],1,"old AABB dirtied");assert.equal(movedRows[14],1,"new AABB dirtied");
    assert.equal(movedRows[3],1,"old position is now known empty");assert.equal(movedRows[11],2,"new position sources ready");
    // GeometryPending authored geometry is Unknown, never hidden by active helper.
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    graphics.gpu_scene.patch(handle,{frameId:18,visibility:{indices:new Uint32Array([0]),
      flags:new Uint32Array([147|16384])}},command);
    const pendingSource=new GeometryQueryInstanceSnapshot(device,graphics.gpu_scene,handle,accounting,command);
    sources.push(pendingSource);
    const pendingGeometry=await GiBrickPoolSnapshot.create({device,generation:21,bricks,source:pendingSource,
      leases:[product.residency.retainQueryGeometry(command,undefined,geometryQueryCut(product.descriptor))],
      materialDirectory:material,materialRevision:1,sourceSignature:"full",referenceCapacity:1024,physicalCapacity:8,
      maximumBytes:16*1024**2,previous:moved,materialLease:retainMaterial(),accounting});
    snapshots.push(pendingGeometry);pendingGeometry.encode(command);command.finish();await command.gpuDone;
    const pendingRows=await read(pendingGeometry.rows);
    assert.equal(pendingRows[11],0,"pending authored geometry cannot certify empty");assert.ok(pendingRows[8]&1);
    // Restore before the independent GiWorld exercise.
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    graphics.gpu_scene.patch(handle,{frameId:19,visibility:{indices:new Uint32Array([0]),flags:new Uint32Array([147])},transforms:{indices:new Uint32Array([0]),
      transforms:new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1])}},command);
    command.finish();await command.gpuDone;
    // Same owner exercises delayed real Query WorkingSet and abort/retry. No fake cut injection.
    worldOwner=new GiWorld(device,1,accounting,{levels:1,logicalBricksPerAxis:2,brickCapacity:8,pendingBrickCapacity:2,sourceReferenceCapacity:1024});
    const view={};worldOwner.setView(view,[0,0,0]);
    const input=()=>({command:GPUCommandContext.create(graphics,"Renderer/visibility-frame"),scene:graphics.gpu_scene,
      world:handle,products:[product.residency],materialDirectory:material,materialRevision:1,retainMaterial});
    let frame;
    for(let i=0;i<4;i++) {
      const request=input();command=request.command;frame=await worldOwner.prepare(request);
      command.finish();await command.gpuDone;
      await new Promise(resolve=>setTimeout(resolve,0));
    }
    let rows=await read(frame.snapshot.rows);
    assert.ok(rows.some((value,index)=>index%8===3&&value===2),"delayed cut becomes real source-ready brick");
    const before=frame.snapshot;
    worldOwner.setView(view,[.1,.1,.1]);
    const stable=input();command=stable.command;frame=await worldOwner.prepare(stable);
    assert.equal(frame.rebuilt,false,"small camera motion reuses immutable assignment");command.finish();await command.gpuDone;
    const builder=new AppearanceGraphBuilder();builder.output("baseColor",builder.constant([.2,.4,.6]));
    const binding=createNativeGiBindings({graph:compileAppearanceGraph(builder.build()),bindingSet:{id:0,generation:1,bankDescriptors:[],textureBanks:[]},
      textureRoutingRefs:new Map(),textureMipRanges:new Map(),texturePublications:new Map(),obtainSampler:d=>graphics.samplers.obtain(d)},false,true);
    const geometryMaterials=[{materialSlot:0,binding,constants:Float32Array.from(binding.program.constants)}];
    // Count encoded passes across an asynchronous preparation on one command.
    const countPasses=async(command,encode)=>{
      const encoder=command.gpu_encoder,begin=encoder.beginComputePass;let passes=0;
      encoder.beginComputePass=function(...args){passes++;return begin.apply(this,args);};
      try{await encode();}finally{encoder.beginComputePass=begin;}
      return passes;
    };
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    await worldOwner.prepareGeometry({command,materials:geometryMaterials});
    command.abort(new Error("world geometry abort"));
    assert.equal(worldOwner.world.boundGeneration,0,"aborted bind does not publish the snapshot binding");
    let batches=0;
    for(;;) {
      command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      const store=await worldOwner.prepareGeometry({command,materials:geometryMaterials});
      command.finish();await command.gpuDone;await new Promise(resolve=>setTimeout(resolve,20));
      batches++;
      const pendingRows=await read(frame.snapshot.rows),pendingControl=await read(frame.snapshot.control);
      const dirty=Array.from({length:frame.snapshot.bricks.length},(_,i)=>i).filter(i=>pendingRows[i*8+3]===2&&pendingRows[i*8+6]!==0);
      assert.equal(pendingControl[5],dirty.length,"completed batch refills the entire dirty backlog");
      const queued=Array.from({length:pendingControl[6]},(_,i)=>pendingControl[frame.snapshot.layout.buildQueueWordOffset+i*4]);
      assert.ok(queued.every(i=>dirty.includes(i)),"pending queue contains only unfinished geometry");
      if(store.buildBacklog===0) break;
      assert.ok(batches<16,"bounded cold batches drain the complete backlog");
    }
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    const idlePasses=await countPasses(command,()=>worldOwner.prepareGeometry({command,materials:geometryMaterials}));
    command.finish();await command.gpuDone;
    assert.equal(idlePasses,0,"a stable built world encodes no cold build pass");
    const builtBefore=(await read(worldOwner.world.control))[11];
    assert.equal(worldOwner.sealGeometry(),true,"zero fenced backlog releases every source pin");
    assert.equal(frame.snapshot.acceptsGeometryBuilds,false,"sealed snapshot forbids reading released payload");
    // Re-capture identical full brick keys: retained rows keep slots/generations,
    // so the persistent store rebinds without rebuilding any brick.
    worldOwner.demand.revision++;
    for(let i=0;i<4;i++) {
      const request=input();command=request.command;frame=await worldOwner.prepare(request);
      command.finish();await command.gpuDone;await new Promise(resolve=>setTimeout(resolve,0));
    }
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    await worldOwner.prepareGeometry({command,materials:geometryMaterials});command.finish();await command.gpuDone;
    const reusedControl=await read(frame.snapshot.control);
    assert.equal(reusedControl[5],0,"reused valid geometry leaves no stale dirty work");
    assert.equal((await read(worldOwner.world.control))[11],builtBefore,"no retained brick is rebuilt across generations");
    const radianceLights=new GPULightCollection(graphics,new SceneLights());
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");radianceLights.build(command);command.finish();await command.gpuDone;
    const radianceSky=device.createTexture({size:[1,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});
    const skyView=radianceSky.createView();
    let radianceRetains=0;
    const lighting=(epoch,view=skyView)=>({lightEpoch:epoch,environmentEpoch:epoch,lights:radianceLights,environment:view,
      sunDirection:[0,0,1],sunIrradiance:[0,0,0],retain:()=>{radianceRetains++;return{valid:true,release:()=>radianceRetains--};}});
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    await worldOwner.prepareGeometry({command,materials:geometryMaterials});
    await worldOwner.prepareLighting(command,lighting(1),{serial:1});
    command.abort(new Error("world lighting abort"));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(worldOwner.worldLighting,null,"aborted lighting candidate does not publish an owner");
    let owner;
    for(let i=0;i<4;i++) {
      command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      await worldOwner.prepareGeometry({command,materials:geometryMaterials});
      const next=await worldOwner.prepareLighting(command,lighting(i+1),{serial:i+2});
      command.finish();await command.gpuDone;
      if(owner!==undefined) assert.equal(next,owner,"per-frame epochs reuse the captured lighting owner");
      owner=next;
    }
    command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
    await worldOwner.prepareGeometry({command,materials:geometryMaterials});
    const relit=await worldOwner.prepareLighting(command,lighting(9,radianceSky.createView()),{serial:9});
    command.finish();await command.gpuDone;
    assert.ok(relit!==owner,"a new environment capture replaces the lighting owner after submission");
    assert.equal(worldOwner.worldLighting,relit);
    // Exhausted slot generation is a whole rejection before allocation.
    const savedGeneration=worldOwner.generation;
    worldOwner.generation=0xfffffffe;
    worldOwner.setView(view,[1.7,0,0]);
    const exhausted=input();command=exhausted.command;
    let exhaustion;
    try { await worldOwner.prepare(exhausted); } catch(error) { exhaustion=error; }
    assert.ok(exhaustion instanceof RangeError && /generation exhausted/.test(exhaustion.message));
    command.abort(new Error("generation exhaustion test"));
    worldOwner.generation=savedGeneration;
    worldOwner.setView(view,[0,0,0]);
    worldOwner.setView(view,[1.7,0,0]);
    const abortInput=input();command=abortInput.command;await worldOwner.prepare(abortInput);command.abort(new Error("world abort"));
    const retry=input();command=retry.command;frame=await worldOwner.prepare(retry);command.finish();await command.gpuDone;
    assert.ok(frame.snapshot.generation>before.generation);
    const secondView={};worldOwner.setView(secondView,[1.7,0,0]);
    const multiple=input();command=multiple.command;frame=await worldOwner.prepare(multiple);command.finish();await command.gpuDone;
    worldOwner.releaseView(view);
    const surviving=input();command=surviving.command;frame=await worldOwner.prepare(surviving);command.finish();await command.gpuDone;
    assert.ok(frame.snapshot.valid,"one View retire keeps the other Scene consumer alive");
    worldOwner.releaseView(secondView);
    const emptyView=input();command=emptyView.command;frame=await worldOwner.prepare(emptyView);command.finish();await command.gpuDone;
    assert.equal(frame.snapshot.bricks.length,0,"last View removal releases its world demand");
    worldOwner.retire();
    for (const snapshot of snapshots) await snapshot.retire();
    for (const source of sources) source.destroy();
    await device.queue.onSubmittedWorkDone();await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(materialRetains,0,"material captures retired once");
    await new Promise(resolve=>setTimeout(resolve,50));
    assert.equal(accounting.snapshot().totalBytes,0,"all GI snapshot/source/world accounting returns to zero");
    assert.equal(radianceRetains,0,"world releases every lighting capture lease");
    radianceLights.destroy();radianceSky.destroy();
    // A real secondary device loss tears down snapshots before late retire callbacks.
    const adapter=await navigator.gpu.requestAdapter();assert.ok(adapter);
    assert.ok(adapter.limits.maxStorageBuffersPerShaderStage >= 16);
    const lostDevice=await adapter.requestDevice({requiredLimits:{maxStorageBuffersPerShaderStage:16}});
    const lostGraphics=new GraphicsContext(lostDevice), lossLedger=new ResourceAccounting();
    let lossMaterialReleased=0;
    const lossMaterial=lostDevice.createBuffer({size:16,usage:GPUBufferUsage.STORAGE});
    const lossWorld=new GiWorld(lostDevice,2,lossLedger,{levels:1,logicalBricksPerAxis:2,brickCapacity:8,pendingBrickCapacity:2,sourceReferenceCapacity:16});
    command=GPUCommandContext.create(lostGraphics,"Renderer/visibility-frame");
    const lossHandle=lostGraphics.gpu_scene.instantiate({count:0,geometryHandles:[],geometryIndices:new Uint32Array(0),
      materialHandles:new Uint32Array(0),currentTransforms:new Float32Array(0),flags:new Uint32Array(0),boundsSpheres:new Float32Array(0)},command);
    command.finish();await command.gpuDone;
    lossWorld.setView({},[0,0,0]);
    command=GPUCommandContext.create(lostGraphics,"Renderer/visibility-frame");
    await lossWorld.prepare({command,scene:lostGraphics.gpu_scene,world:lossHandle,products:[],materialDirectory:lossMaterial,
      materialRevision:1,retainMaterial:()=>({valid:true,isCurrent:()=>true,release:()=>lossMaterialReleased++})});
    command.finish();await command.gpuDone;
    command=GPUCommandContext.create(lostGraphics,"Renderer/visibility-frame");
    const lossBuilder=new AppearanceGraphBuilder();lossBuilder.output("baseColor",lossBuilder.constant([.2,.4,.6]));
    const lossBinding=createNativeGiBindings({graph:compileAppearanceGraph(lossBuilder.build()),bindingSet:{id:0,generation:1,bankDescriptors:[],textureBanks:[]},
      textureRoutingRefs:new Map(),textureMipRanges:new Map(),texturePublications:new Map(),obtainSampler:d=>lostGraphics.samplers.obtain(d)},false,true);
    await lossWorld.prepareGeometry({command,materials:[{materialSlot:0,binding:lossBinding,constants:Float32Array.from(lossBinding.program.constants)}]});
    const lossLights=new GPULightCollection(lostGraphics,new SceneLights());lossLights.build(command);
    const lossSky=lostDevice.createTexture({size:[1,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING});
    await lossWorld.prepareLighting(command,{lightEpoch:1,environmentEpoch:1,lights:lossLights,environment:lossSky.createView(),
      sunDirection:[0,0,1],sunIrradiance:[0,0,0],retain:()=>({valid:true,release(){}})},{serial:1});
    command.finish();await command.gpuDone;
    assert.ok(lossLedger.snapshot().totalBytes>0,"loss world owns its store and lighting");
    lostDevice.destroy();await lostDevice.lost;await new Promise(resolve=>setTimeout(resolve,0));
    lossWorld.retire();lossWorld.retire();
    assert.equal(lossMaterialReleased,1,"loss followed by late retirement is idempotent");
    assert.equal(lossLedger.snapshot().totalBytes,0,"device loss releases GI buffers and captures");
    lostGraphics.destroy();
    return { scope:"M1 actual Product snapshot/coverage/assignment and World demand transaction", snapshots:snapshots.length, delayedWorld:true, accountingBytes:0 };
  } finally {
    if(command&&!command.closed)command.abort();
    worldOwner?.retire();
    for(const snapshot of snapshots)await snapshot.retire();
    for(const source of sources)source.destroy();
    releaseAssets?.();
    product?.release?.();products.destroy?.();
    for(const buffer of buffers)buffer.destroy();graphics.destroy?.();
  }
}
