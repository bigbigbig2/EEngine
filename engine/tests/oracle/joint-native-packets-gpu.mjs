import assert from 'node:assert/strict';
import {giCompactMaterialPacketLayout,giCompactMaterialPacketClassifyWgsl,giCompactMaterialPacketsWgsl,giCompactMaterialArenaLayout,giCompactMaterialArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_material.js';
import {giCompactFactArenaLayout,giCompactFactArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_query.js';
import {giCompactExpandedRouteWords} from '../../.test-dist/render/gi/GiSceneMaterials.js';

/** Real production packet reset/classify and its actual packet loader. This
 * correctness-only fixture does not substitute a toy material for the Native
 * evaluator. It proves queue membership, dispatch, stale reset and precise
 * initialization independently of the existing native closure oracle. */
export async function runJointNativePacketsGpu(device){
 const routes=4,actual=257,launched=Math.ceil(actual/32)*32,capacity=320;
 const layout=giCompactMaterialPacketLayout(capacity,routes);
 const hitLayout=giCompactFactArenaLayout(capacity,device.limits.minStorageBufferOffsetAlignment),matLayout=giCompactMaterialArenaLayout(capacity,16);
 const facts=new Uint32Array(hitLayout.bytes/4),mats=new Uint32Array(matLayout.bytes/4),rays=new Float32Array(capacity*12),rayWords=new Uint32Array(rays.buffer);
 facts.fill(0xdeadbeef);mats.fill(0xdeadbeef);
 facts.set(giCompactFactArenaFooter(hitLayout),hitLayout.footerOffset/4);mats.set(giCompactMaterialArenaFooter(matLayout),matLayout.footerOffset/4);
 const directory=Uint32Array.of(1,0,1,0,2,0,3,0,0x80000005,0,0,0);
 const words=giCompactExpandedRouteWords(directory,[{bases:Uint32Array.of(0,10,0xffffffff,0xffffffff,0xffffffff,0xffffffff,0,1,0xffffffff,0xffffffff,0xffffffff,0xffffffff),members:2},{bases:Uint32Array.of(0xffffffff,0xffffffff,20,0xffffffff,0xffffffff,0xffffffff),members:1},{bases:Uint32Array.of(0xffffffff,0xffffffff,0xffffffff,30,0xffffffff,0xffffffff),members:1}]);
 assert.deepEqual(Array.from(words),[0,1,2,3,0x80000005,0x80000002]);
 const expected=Array.from({length:routes},()=>[]),reason=new Uint32Array(capacity);
 const makeLane=(i,status,slot)=>{
  facts.fill(0,i*20,i*20+20);facts.set([status,i,slot,1,13,7,i,2],i*20);
  if(i<actual){rays.set([i*.001,0,1,.004,0,0,-1,512],i*12);rayWords.set([4,11,0xffffffff,0],i*12+8);}
  reason[i]=2;
  if(status===1&&slot<words.length){const r=words[slot];if(r<routes)expected[r].push(i);else reason[i]=r&0x7fffffff;}
 };
 // Exact 256 boundary: route2 is only present in the second workgroup.
 // route3 has a declared frozen source but no actual member lane.
 for(let i=0;i<launched;i++){
  if(i>=actual)makeLane(i,0,0);
  else if(i===256)makeLane(i,1,2);
  else if(i%13===0)makeLane(i,2,0);
  else if(i%11===0)makeLane(i,0,0);
  else if(i%17===0)makeLane(i,1,4);
  else if(i%19===0)makeLane(i,1,5);
  else if(i%23===0)makeLane(i,1,100);
  else makeLane(i,1,i%2);
 }
 const all=[],readbacks=[],storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const make=(size,usage=storage,data)=>{const b=device.createBuffer({size,usage});all.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const entry=(binding,buffer)=>({binding,resource:{buffer}});
 const group=(p,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(0),entries});
 const compile=(module,entryPoint)=>device.createComputePipelineAsync({label:`joint-native-packets/${entryPoint}`,layout:'auto',compute:{module,entryPoint}});
 try{
  const module=device.createShaderModule({code:giCompactMaterialPacketClassifyWgsl(routes)});
  const consumer=device.createShaderModule({code:`
@group(0) @binding(0) var<storage,read> packetData:array<u32>;
@group(0) @binding(1) var<storage,read_write> visits:array<atomic<u32>>;
@group(0) @binding(2) var<uniform> route:vec4u;
${giCompactMaterialPacketsWgsl(routes,'packetData')}
@compute @workgroup_size(32) fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lid:u32){
 let packet=gi_material_packet_load(route.x,group.x);if lid>=packet.y{return;}
 let index=packetData[packet.x+lid];if index<arrayLength(&visits)/2u{atomicAdd(&visits[index*2u],1u);atomicOr(&visits[index*2u+1u],1u<<route.x);}
}`});
  const [reset,classify,consume]=await Promise.all([compile(module,'gi_reset_packets'),compile(module,'gi_classify_packets'),compile(consumer,'main')]);
  const fb=make(facts.byteLength,storage,facts),mb=make(mats.byteLength,storage,mats),rb=make(rays.byteLength,storage,rays),table=make(words.byteLength,storage,words);
  const args=make(layout.argsBytes,storage|GPUBufferUsage.INDIRECT,new Uint32Array(layout.argsBytes/4).fill(0xdeadbeef)),classArgs=make(layout.classifyArgsBytes,storage|GPUBufferUsage.INDIRECT,Uint32Array.of(8,9,10,11));
  const input=make(16,storage|GPUBufferUsage.INDIRECT,Uint32Array.of(launched/32,1,1,actual)),emptyInput=make(16,storage|GPUBufferUsage.INDIRECT,Uint32Array.of(0,1,1,0));
  const ext=make(16,storage,Uint32Array.of(7,8,9,10)),payload=make(layout.payloadBytes,storage,new Uint32Array(layout.payloadBytes/4).fill(0xdeadbeef));
  const visits=make(capacity*8,storage),emptyVisits=make(capacity*8,storage);
  const routeParams=Array.from({length:routes},(_,r)=>make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(r,0,0,0)));
  const enc=device.createCommandEncoder();
  const run=(source,destination)=>{
   const pass=enc.beginComputePass();pass.setPipeline(reset);
   pass.setBindGroup(0,group(reset,[entry(5,args),entry(6,source),entry(7,ext),entry(8,classArgs)]));pass.dispatchWorkgroups(1);
   pass.setPipeline(classify);pass.setBindGroup(0,group(classify,[entry(0,fb),entry(1,rb),entry(2,table),entry(3,mb),entry(4,payload),entry(5,args),entry(6,source)]));pass.dispatchWorkgroupsIndirect(classArgs,0);
   pass.setPipeline(consume);for(let r=0;r<routes;r++){pass.setBindGroup(0,group(consume,[entry(0,payload),entry(1,destination),entry(2,routeParams[r])]));pass.dispatchWorkgroupsIndirect(args,r*16);}pass.end();
  };
  const read=b=>{const x=make(b.size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);enc.copyBufferToBuffer(b,0,x,0,b.size);readbacks.push(x);return x;};
  run(input,visits);const first=[args,classArgs,ext,payload,fb,mb,visits].map(read);
  run(emptyInput,emptyVisits);const second=[args,classArgs,ext,emptyVisits].map(read);
  device.queue.submit([enc.finish()]);await device.queue.onSubmittedWorkDone();for(const x of readbacks)await x.mapAsync(GPUMapMode.READ);
  const mapped=x=>new Uint32Array(x.getMappedRange()),[a,c,e,p,h,m,v]=first.map(mapped);
  const expectedPackets=expected.map(lanes=>[0,1].reduce((sum,g)=>sum+Math.ceil(lanes.filter(i=>Math.floor(i/256)===g).length/32),0));
  assert.deepEqual(Array.from(c),[2,1,1,0]);assert.deepEqual(Array.from(e),[0,0,0,0]);
  const seen=new Set();
  for(let r=0;r<routes;r++){
   assert.deepEqual(Array.from(a.subarray(r*4,r*4+4)),[expectedPackets[r],1,1,0]);
   const actualLanes=[];
   for(let j=0;j<a[r*4];j++){
    const at=layout.capacity+(r*layout.packetCapacity+j)*2,base=p[at],n=p[at+1];assert.ok(n>0&&n<=32);assert.ok(base+n<=layout.capacity);assert.equal(Math.floor(base/256),Math.floor((base+n-1)/256));
    for(let k=0;k<n;k++){const i=p[base+k];assert.ok(!seen.has(i));seen.add(i);actualLanes.push(i);assert.equal(Math.floor(i/256),Math.floor(base/256));}
   }
   assert.deepEqual(actualLanes.sort((x,y)=>x-y),expected[r]);
  }
  assert.equal(a[3*4],0);assert.equal(a[2*4],1);assert.ok(seen.has(256));
  const expectedMap=new Map(expected.flatMap((indices,r)=>indices.map(i=>[i,r])));
  const f32bits=x=>new Uint32Array(new Float32Array([x]).buffer)[0];
  assert.deepEqual(h.subarray(0,hitLayout.factBytes/4),facts.subarray(0,hitLayout.factBytes/4));
  for(let i=0;i<capacity;i++){
   assert.equal(v[i*2],Number(expectedMap.has(i)));assert.equal(v[i*2+1],expectedMap.has(i)?1<<expectedMap.get(i):0);
   const geometric=hitLayout.geometricOffset/4+i*4,matBase=i*24;
   if(i<launched){
    assert.deepEqual(Array.from(h.subarray(geometric,geometric+4)),[0,0,0,0]);
    assert.equal(m[matLayout.mapOffset/4+i],0xffffffff);assert.equal(m[matBase+20],f32bits(reason[i]));assert.equal(m[matBase+23],0);
    for(let k=0;k<24;k++)if(k!==20)assert.equal(m[matBase+k],0);
   }else{
    assert.deepEqual(h.subarray(geometric,geometric+4),facts.subarray(geometric,geometric+4));
    assert.deepEqual(m.subarray(matBase,matBase+24),mats.subarray(matBase,matBase+24));assert.equal(m[matLayout.mapOffset/4+i],0xdeadbeef);
   }
  }
  assert.deepEqual(h.subarray(hitLayout.footerOffset/4),giCompactFactArenaFooter(hitLayout));
  assert.deepEqual(m.subarray(matLayout.footerOffset/4),giCompactMaterialArenaFooter(matLayout));
  const [za,zc,ze,zv]=second.map(mapped);for(let r=0;r<routes;r++)assert.deepEqual(Array.from(za.subarray(r*4,r*4+4)),[0,1,1,0]);
  assert.deepEqual(Array.from(zc),[0,1,1,0]);assert.deepEqual(Array.from(ze),[0,0,0,0]);assert.ok(zv.every(x=>x===0));
  return {actual,launched,capacity,expandedRoutes:routes,routedLanes:seen.size,packetGroups:expectedPackets,emptyRouteSkipped:true,cross256Boundary:true,packetConsumptionExactlyOnce:true,missUnknownPaddedCleared:true,unlaunchedUntouched:true,staleZeroDispatchReset:true,correctnessOnly:true};
 }finally{for(const r of readbacks){if(r.mapState==='mapped')r.unmap();}for(const b of all)b.destroy();}
}
