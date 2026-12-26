import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE, packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES, GI_SCENE_HIT_RAY_CONTEXT_WORDS } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { decodeQueryHeader,QUERY_HEADER_BYTES } from "../../.test-dist/gpu/QueryQueueAbi.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { cookGiB1Panel } from "./gi-b1-exact-leaf-gpu.mjs";

const rays = [
  { origin: [0, 0.5, 0.25], direction: [1, 0, 0], limit: 5, status: 1, ordinal: 1, distance: 2, material: 31 },
  { origin: [0, -0.5, 0.25], direction: [1, 0, 0], limit: 5, status: 1, ordinal: 0, distance: 4, material: 47 },
  { origin: [0, 3, 0.25], direction: [1, 0, 0], limit: 5, status: 0, distance: 5 },
  { origin: [0, 0.5, 0.25], direction: [1, 0, 0], near: 2.001, limit: 5, status: 1, ordinal: 0, distance: 4, material: 47 },
  { origin: [5, 0.5, 0.25], direction: [-1, 0, 0], limit: 5, status: 1, ordinal: 0, distance: 1, material: 47 },
  { origin: [0, 0.5, 0.25], direction: [1, 0, 0], limit: 1, status: 0, distance: 1 },
];

export async function runGiB1SceneQueryWideGpu(device) {
  return runGiB1SceneQueryGpu(device, true);
}

export async function runGiB1SceneQueryGpu(device, wide = false, auditRayContext = false, auditArenaBudget = false) {
  const auditRays = [];
  if (auditRayContext) {
    const target = [2, 0.5, 0.25];
    for (const raw of [[1,.1,.2], [-1,.15,-.1]]) {
      const direction = raw.map(v => v / Math.hypot(...raw));
      const distance = 1;
      auditRays.push({ origin: target.map((v,i)=>v-distance*direction[i]), direction, limit:3, status:1, ordinal:1, distance, material:31 });
    }
  }
  const allRays = auditRayContext ? [...rays,...auditRays] : rays;
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 1024 * 1024,
    residency: { configuredCapacityBytes: 4 * 1024 * 1024 },
  });
  const allocations = [];
  const leases = [];
  const queries = [];
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const buffer = (label, size, usage, data) => {
    const value = device.createBuffer({ label, size, usage });
    allocations.push(value);
    if (data) device.queue.writeBuffer(value, 0, data);
    return value;
  };
  try {
    for (let index = 0; index < 2; index++) {
      const cooked = await cookGiB1Panel(index);
      const product = await products.load({ descriptor: cooked.product, readPage: cooked.readPage.bind(cooked), release: cooked.release.bind(cooked) });
      leases.push(product.residency.retainQueryGeometry(undefined, 4096));
    }
    assert.notEqual(leases[0].productTableSlot, leases[1].productTableSlot);
    const sourceBytes = new Uint8Array(2 * GPU_INSTANCE_RECORD_STRIDE);
    for (const [ordinal, lease] of leases.entries()) {
      const far = ordinal === 0;
      const model = new Float32Array([2, 0, 0, 0, 0, far ? -3 : 2, 0, 0, 0, 0, 0.5, 0, far ? 4 : 2, far ? 1 : 0, 0, 1]);
      sourceBytes.set(packGpuInstanceRecord({
        geometryRecordIndex: lease.assetReferenceBegin,
        geometryGeneration: lease.productGeneration,
        productTableSlot: lease.productTableSlot,
        instanceLifetimeGeneration: 5,
        materialHandle: far ? 47 : 31,
        flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry | (far ? 0 : GPU_INSTANCE_FLAGS.AlphaTested),
        debugId: ordinal + 1,
        boundsSphere: [0, 0.5, 0.5, 1], boundsMin: [0, 0, 0], boundsMax: [0, 1, 1],
        currentObjectToWorld: model, previousObjectToWorld: model,
      }), ordinal * GPU_INSTANCE_RECORD_STRIDE);
    }
    const source = {
      sourceSnapshot: buffer("cooked instance records", sourceBytes.byteLength, storage, sourceBytes), count: 2,
      records: buffer("affines", 256, storage), bounds: buffer("world bounds", 64, storage),
    };
    const identity = buffer("lineage", 32, storage, Uint32Array.of(1, 5, 0, 1, 2, 5, 0, 1));
    const transformPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: {
      module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }), entryPoint: "main",
    } });
    const transformGroup = device.createBindGroup({ layout: transformPipeline.getBindGroupLayout(0), entries:
      [source.sourceSnapshot, identity, source.records, source.bounds].map((value, binding) => ({ binding, resource: { buffer: value } })) });
    for (const selection of [leases, leases.slice(0, 1), leases.slice(1)]) {
      queries.push(await GiSceneQuery.create(device, source, selection, 4096, undefined, auditArenaBudget?graphics.resource_accounting:undefined, true, wide));
    }
    const inputs = new Float32Array(allRays.length * GI_SCENE_RAY_BYTES / 4);
    for (const [index, ray] of allRays.entries()) {
      const at = index * GI_SCENE_RAY_BYTES / 4;
      inputs.set([...ray.origin, ray.near ?? 0, ...ray.direction, ray.limit], at);
      if (auditRayContext) { new Uint32Array(inputs.buffer)[at+9] = 1; inputs[at+10] = .01; }
    }
    const requests = buffer("requests", inputs.byteLength, storage, inputs);
    const bytes = allRays.length * GI_SCENE_HIT_BYTES;
    const output = buffer("hits", bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
    const readback = buffer("hits readback", bytes * queries.length, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const arenaRows=[];let probeRead=null,probeHeaders=null,growthQuery=null,growthAfterFence=null;
    const probeCount=129,changeCount=65,probeSlots=6,probeStride=probeCount*GI_SCENE_HIT_BYTES;
    let probeRequests=null,probeOutput=null;
    if(auditArenaBudget){
      const repeated=new Float32Array(probeCount*GI_SCENE_RAY_BYTES/4);
      const rawWords=new Uint32Array(inputs.buffer),repeatedWords=new Uint32Array(repeated.buffer),rayWords=GI_SCENE_RAY_BYTES/4;
      for(let i=0;i<probeCount;i++){const from=(i%allRays.length)*rayWords;repeatedWords.set(rawWords.subarray(from,from+rayWords),i*rayWords);}
      probeRequests=buffer("real repeated bounded arena rays",repeated.byteLength,storage,repeated);
      probeOutput=buffer("real bounded arena hits",probeStride,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST);
      probeRead=buffer("real bounded arena hit proofs",probeStride*probeSlots,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
      probeHeaders=buffer("real bounded arena header proofs",QUERY_HEADER_BYTES*probeSlots,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
      // Same retained real geometry, deliberately uncached exact route. This
      // separately proves genuine growth while an earlier command use is live.
      growthQuery=await GiSceneQuery.create(device,source,leases,1024*1024,undefined,graphics.resource_accounting,false,wide);
      queries.push(growthQuery);
    }
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    function arenaProbe(q,count,label,baseline){
      const slot=arenaRows.length;
      command.clearBuffer(probeOutput,0,probeStride);
      q.encode(command,probeRequests,probeOutput,count);
      const e=q.lastMultiWaveArenaEvidence,arena=q.queryHeadersBuffer;
      assert.ok(e&&arena&&e.commandId===command.id,label+" actual multi-wave receipt");
      command.copyBufferToBuffer(probeOutput,0,probeRead,slot*probeStride,count*GI_SCENE_HIT_BYTES);
      command.copyBufferToBuffer(arena,0,probeHeaders,slot*QUERY_HEADER_BYTES,QUERY_HEADER_BYTES);
      const row={label,count,baseline,arena,evidence:{...e},bytes:q.byteLength};arenaRows.push(row);return row;
    }
    try {
      const pass = command.gpu_encoder.beginComputePass();
      pass.setPipeline(transformPipeline);
      pass.setBindGroup(0, transformGroup);
      pass.dispatchWorkgroups(1);
      pass.end();
      for (const [index, query] of queries.slice(0,3).entries()) {
        // Invalid hit attributes intentionally have no physical payload; clear
        // both baseline and probe storage to compare exact complete words.
        command.clearBuffer(output,0,bytes);
        query.encode(command, requests, output, allRays.length);
        command.copyBufferToBuffer(output, 0, readback, index * bytes, bytes);
      }
      if(auditArenaBudget){
        const q=queries[0],a=arenaProbe(q,probeCount,"budget capped initial",0),b=arenaProbe(q,probeCount,"budget same count",0),c=arenaProbe(q,changeCount,"budget changed count",0);
        assert.ok(a.evidence.budgetLimited&&a.evidence.ownerMaximumBytes===4096,"actual 4KiB service must be budget-limited");
        assert.ok(a.arena===b.arena&&b.arena===c.arena&&a.evidence.allocations===b.evidence.allocations&&b.evidence.allocations===c.evidence.allocations,"budget-limited repeats reallocated arena");
        assert.ok(a.bytes===b.bytes&&b.bytes===c.bytes&&c.bytes<=4096,"real owner bytes grew on same/changed capped requests");
        arenaProbe(queries[1],probeCount,"budget real missing-near",1);
        const g0=arenaProbe(growthQuery,allRays.length,"admitted growth old arena",0),g1=arenaProbe(growthQuery,probeCount,"admitted growth new arena",0);
        assert.ok(g0.arena!==g1.arena&&g1.evidence.allocations===g0.evidence.allocations+1&&g1.evidence.retirements===g0.evidence.retirements+1,"actual owner did not publish distinct larger arena");
        assert.ok(g1.evidence.admittedCont>g0.evidence.admittedCont&&g1.evidence.admittedSpill>=g0.evidence.admittedSpill,"actual grown layout lost admitted capacity");
        assert.ok(g1.bytes===g0.bytes+g1.arena.size&&g1.bytes<=1024*1024,"old in-flight arena must remain charged before fence");
      }
      command.finish();
      await command.gpuDone;
      if(auditArenaBudget){
        await new Promise(resolve=>setTimeout(resolve,0));
        growthAfterFence=growthQuery.byteLength;
        const g0=arenaRows[4],g1=arenaRows[5];
        assert.equal(growthAfterFence,g1.bytes-g0.arena.size,"retired old actual arena not released after its user's fence");
      }
    } finally {
      if (!command.closed) command.abort();
    }
    await readback.mapAsync(GPUMapMode.READ);
    const data = readback.getMappedRange();
    const words = new Uint32Array(data);
    const floats = new Float32Array(data);
    const rayContext = [];
    for (const [index, ray] of allRays.entries()) {
      const at = index * GI_SCENE_HIT_BYTES / 4;
      assert.equal(words[at], ray.status, `ray ${index} status`);
      assert.ok(Math.abs(floats[at + 8] - ray.distance) < 1e-5, `ray ${index} distance`);
      if (ray.status === 1) {
        assert.equal(words[at + 1], ray.ordinal);
        assert.equal(words[at + 2], ray.material);
        assert.equal(words[at + 4], leases[ray.ordinal].productTableSlot);
        assert.equal(words[at + 5], leases[ray.ordinal].productGeneration);
        if(auditRayContext){
          const w=GI_SCENE_HIT_RAY_CONTEXT_WORDS;
          assert.equal(floats[at+w.valid],1,'real resolved attributes');
          const outgoing=[floats[at+w.outgoingX],floats[at+w.outgoingY],floats[at+w.outgoingZ]];
          const front=floats[at+w.front]===1;
          const n=Array.from(floats.slice(at+w.geometric,at+w.geometric+3)).map(x=>front?x:-x);
          const authored=ray.ordinal===1?[-1,0,0]:[1,0,0];
          const expectedFront=authored[0]*ray.direction[0]<0;
          assert.equal(front,expectedFront,'original winding with mirrored instance');
          assert.ok(n.every((x,k)=>Math.abs(x-authored[k])<1e-5),'authored normal');
          assert.ok(outgoing.every((x,k)=>Math.abs(x+ray.direction[k])<1e-5),'actual outgoing ray not camera');
          rayContext.push({ray:index,ordinal:ray.ordinal,incoming:ray.direction,outgoing,front,authoredNormal:n});
        }
      }
    }
    const absentNear = bytes / 4;
    assert.equal(words[absentNear], 2);
    assert.equal(words[absentNear + 19], 1);
    assert.ok(Math.abs(floats[absentNear + 8] - 2) < 1e-5);
    const absentFar = 2 * bytes / 4;
    assert.equal(words[absentFar], 1);
    assert.equal(words[absentFar + 2], 31);
    let arenaBudget=null;
    if(auditArenaBudget){
      await Promise.all([probeRead.mapAsync(GPUMapMode.READ),probeHeaders.mapAsync(GPUMapMode.READ)]);
      const probeWords=new Uint32Array(probeRead.getMappedRange()),headers=new Uint32Array(probeHeaders.getMappedRange()),hitWords=GI_SCENE_HIT_BYTES/4;
      const report=arenaRows.map((row,slot)=>{
        const header=decodeQueryHeader(headers.subarray(slot*QUERY_HEADER_BYTES/4,(slot+1)*QUERY_HEADER_BYTES/4));
        assert.equal(header.count,row.count,row.label+" actual direct wave count");
        assert.equal(header.capacity,row.evidence.admittedCont,row.label+" actual continuation capacity");
        assert.equal(header.spillCapacity,row.evidence.admittedSpill,row.label+" actual spill capacity");
        const statuses={};let mismatches=0;
        for(let i=0;i<row.count;i++){
          const src=(row.baseline*allRays.length+i%allRays.length)*hitWords,dst=slot*probeStride/4+i*hitWords;
          statuses[probeWords[dst]]=(statuses[probeWords[dst]]??0)+1;
          for(let k=0;k<hitWords;k++)if(words[src+k]!==probeWords[dst+k])mismatches++;
        }
        assert.equal(mismatches,0,row.label+" exact prior real hit/miss/unknown words changed");
        if(row.baseline===1)assert.ok(statuses[2]>0,"actual missing near source not represented as Unknown");
        return {label:row.label,count:row.count,bytes:row.bytes,evidence:row.evidence,header,statuses,mismatches};
      });
      probeRead.unmap();probeHeaders.unmap();arenaBudget={report,growthAfterFence};
    }
    readback.unmap();
    return { arenaBudget,rays: allRays.length, ...(auditRayContext?{rayContext,stride:GI_SCENE_HIT_BYTES}:{}), products: leases.length, missingNear: "unknown", missingFar: "nearest-hit" };
  } finally {
    await device.queue.onSubmittedWorkDone();
    await Promise.all(queries.map((query) => query.retire()));
    for (const lease of leases) lease.release();
    for (const value of allocations) value.destroy();
    products.destroy();
    graphics.destroy();
  }
}

export async function runGiB1RayContextGpu(device){return runGiB1SceneQueryGpu(device,false,true);}
export async function runGiB1RayContextWideGpu(device){return runGiB1SceneQueryGpu(device,true,true);}

export async function runGiB1ArenaBudgetGpu(device){return runGiB1SceneQueryGpu(device,false,false,true);}

/** Many real overlapping TLAS boxes with geometrically missed triangles before
 * a farther real source. This crosses all three historical artificial work
 * limits, yet the actual unique finite structure must return nearest/miss. */
export async function runTransportClosestStructuralGpu(device){
  const graphics=new GraphicsContext(device),products=new GeometryProductMultiRuntimeV1(device,{metadataBytes:1024*1024,residency:{configuredCapacityBytes:4*1024*1024}}),allocations=[],leases=[],queries=[];
  const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
  const buffer=(label,size,usage,data)=>{const b=device.createBuffer({label,size,usage});allocations.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
  const misses=800,count=misses+1;
  try{
    for(const [revision,triangle] of [[0,true],[1,false]]){const c=await cookGiB1Panel(revision,triangle),p=await products.load({descriptor:c.product,readPage:c.readPage.bind(c),release:c.release.bind(c)});leases.push(p.residency.retainQueryGeometry(undefined,4096));}
    const sourceBytes=new Uint8Array(count*GPU_INSTANCE_RECORD_STRIDE),identity=new Uint32Array(count*4);
    for(let i=0;i<count;i++){const target=i===misses,lease=leases[target?1:0],m=Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,i+1,0,0,1);
      sourceBytes.set(packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,instanceLifetimeGeneration:5,materialHandle:target?47:31,flags:GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry,debugId:i+1,boundsSphere:[0,.5,.5,1],boundsMin:[0,0,0],boundsMax:[0,1,1],currentObjectToWorld:m,previousObjectToWorld:m}),i*GPU_INSTANCE_RECORD_STRIDE);
      identity.set([i+1,5,0,1],i*4);}
    const source={sourceSnapshot:buffer("closest structural actual packed instances",sourceBytes.byteLength,storage,sourceBytes),count,records:buffer("closest structural affines",count*128,storage),bounds:buffer("closest structural bounds",count*32,storage)};
    const lineage=buffer("closest structural lineage",identity.byteLength,storage,identity);
    const transform=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:geometryQueryTransformsWgsl()}),entryPoint:"main"}}),group=device.createBindGroup({layout:transform.getBindGroupLayout(0),entries:[source.sourceSnapshot,lineage,source.records,source.bounds].map((buffer,binding)=>({binding,resource:{buffer}}))});
    // Test both real cached and uncached source profiles, and the existing
    // missing target lease negative. No injected winner or invalid shader limit.
    for(const [selection,cache] of [[leases,true],[leases,false],[leases.slice(0,1),true]])queries.push(await GiSceneQuery.create(device,source,selection,32*1024*1024,undefined,graphics.resource_accounting,cache,false));
    const rows=[{origin:[0,.25,.75],far:900,expected:1,t:801,ordinal:800,material:47,deep:true},{origin:[0,.25,.75],far:800.5,expected:0,t:800.5,deep:true},{origin:[0,.75,.25],far:900,expected:1,t:1,ordinal:0,material:31,deep:false},{origin:[0,1.5,.5],far:900,expected:0,t:900,deep:false}];
    const rayWords=new Float32Array(rows.length*GI_SCENE_RAY_BYTES/4);for(let i=0;i<rows.length;i++)rayWords.set([...rows[i].origin,0,1,0,0,rows[i].far],i*GI_SCENE_RAY_BYTES/4);
    const req=buffer("closest structural actual rays",rayWords.byteLength,storage,rayWords),size=rows.length*GI_SCENE_HIT_BYTES,hit=buffer("closest structural actual hits",size,storage|GPUBufferUsage.COPY_SRC),read=buffer("closest structural readback",size*queries.length,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
    const command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");try{const p=command.gpu_encoder.beginComputePass();p.setPipeline(transform);p.setBindGroup(0,group);p.dispatchWorkgroups(Math.ceil(count/128));p.end();for(let j=0;j<queries.length;j++){command.clearBuffer(hit,0,size);queries[j].encode(command,req,hit,rows.length);command.copyBufferToBuffer(hit,0,read,j*size,size);}command.finish();await command.gpuDone;}finally{if(!command.closed)command.abort();}
    await read.mapAsync(GPUMapMode.READ);const words=new Uint32Array(read.getMappedRange()),floats=new Float32Array(words.buffer),report=[];for(let j=0;j<queries.length;j++){const result=[];for(let i=0;i<rows.length;i++){const at=(j*rows.length+i)*GI_SCENE_HIT_BYTES/4,r=rows[i],expected=j===2&&i===0?2:r.expected,// Missing source has no physical intersection to return: actual closest query reports its conservative world-AABB entry. The target is a flat x=801 plane, origin.x=0 and direction.x=1; the production error envelope is max(1e-6,(abs(bounds)+abs(origin))*2e-6). This is the independently computed exact f32 lower bound, not a broadened nearest-hit tolerance.
      t=j===2&&i===0?Math.fround(801-Math.fround(Math.fround(801)*Math.fround(0.000002))):r.t;
      const raw={status:words[at],distance:floats[at+8],distanceBits:words[at+8],expected,expectedDistance:t,identity:Array.from(words.slice(at,at+4)),geometry:Array.from(words.slice(at+4,at+8)),work:Array.from(words.slice(at+16,at+20))};
      assert.equal(words[at],expected,`profile ${j} ray ${i} real status ${JSON.stringify(raw)}`);
      if(expected===2){assert.equal(floats[at+8],t,`profile ${j} ray ${i} exact conservative unknown interval ${JSON.stringify(raw)}`);assert.ok(t<801&&t>800.5,"unknown interval below its actual missing source, not an invented hit");}
      else assert.ok(Math.abs(floats[at+8]-t)<1e-3,`profile ${j} ray ${i} real distance ${JSON.stringify(raw)}`);if(expected===1){assert.equal(words[at+1],r.ordinal);assert.equal(words[at+2],r.material);assert.equal(words[at+4],leases[r.ordinal===800?1:0].productTableSlot);}if(r.deep){assert.ok(words[at+16]>256,`actual BLAS nodes crossed old cap: ${words[at+16]}`);assert.ok(words[at+17]>768,`actual triangle tests crossed old cap: ${words[at+17]}`);}if(expected===2)assert.equal(words[at+19],1,"actual missing target remains canonical Unknown");result.push({status:words[at],distance:floats[at+8],ordinal:words[at+1],material:words[at+2],nodes:words[at+16],triangles:words[at+17],reason:words[at+19]});}report.push(result);}read.unmap();return {count,report,topology:queries.map(q=>q.queryStackTopologyCertificate)};
  }finally{await device.queue.onSubmittedWorkDone();await Promise.all(queries.map(q=>q.retire()));for(const l of leases)l.release();for(const b of allocations)b.destroy();products.destroy();graphics.destroy();}
}
