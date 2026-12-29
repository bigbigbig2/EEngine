/** Compare actual old/new micro-tree construction and one unchanged selected
 * Core8 scalar kernel over the same current cooked geometry. No live renderer
 * modifications or extra production resource ownership. */
const STORAGE=()=>GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
const entry=(binding,buffer,size)=>({binding,resource:{buffer,...(size===undefined?{}:{size})}});
const ok=(v,msg)=>{if(!v)throw Error(msg);};
async function pipeline(device,code,entryPoint,label){
 const mod=device.createShaderModule({code,label}),info=await mod.getCompilationInfo();
 ok(!info.messages.some(x=>x.type==="error"),label+": "+JSON.stringify(info.messages.filter(x=>x.type==="error").map(x=>x.message)));
 return device.createComputePipelineAsync({label,layout:"auto",compute:{module:mod,entryPoint}});
}
function verifyTopology(nodes,leaves,dirs,O,L,header){
 const nf=new Float32Array(nodes.buffer,nodes.byteOffset,nodes.length),df=new Float32Array(dirs.buffer,dirs.byteOffset,dirs.length);
 const records=new Array(L);let roots=0,mixed=0,activeNodes=0,activeLeafGroups=0,hotTriangles=0,coldGroup=0;
 // Actual traversal and source group verification below.
 function visit(idx,outer,ancestors,seenN,seenL,depth){
  ok(depth<=2&&idx>=O+outer*5&&idx<O+outer*5+5&&!seenN.has(idx),"micro node range/unique "+idx);seenN.add(idx);activeNodes++;
  const at=idx*20,origin=nf.subarray(at,at+3),exp=[0,1,2].map(j=>2**(((nodes[at+3]>>>(8*j))&255)-127));
  let inner=0,leaf=0,mask=0;const out=[];
  for(let slot=0;slot<8;slot++){
   const h=slot>>2,sh=(slot&3)*8,m=(nodes[at+6+h]>>>sh)&255;if(!m)continue;
   const low=[0,1,2].map(j=>origin[j]+exp[j]*((nodes[at+8+j*4+h]>>>sh)&255));
   const high=[0,1,2].map(j=>origin[j]+exp[j]*((nodes[at+10+j*4+h]>>>sh)&255));
   const bounds=[...ancestors,{low,high}],off=m&31,kind=m&224;
   ok(off<8&&(kind===32||kind===128),"valid packed CWBVH metadata");
   if(kind===32){inner++;mask|=1<<slot;out.push(...visit(nodes[at+4]+off,outer,bounds,seenN,seenL,depth+1));}
   else{
    leaf++;const li=nodes[at+5]+off,begin=L+outer*32;
    ok(li>=begin&&li<begin+32&&!seenL.has(li),"micro leaf ownership "+li);seenL.add(li);activeLeafGroups++;
    const a=li*4,ol=outer*4,rec=[...leaves.subarray(a,a+4)],count=rec[3]&7,cluster=(rec[3]>>>3)&0x03ffffff;
    ok(rec[0]===leaves[ol]&&rec[1]===leaves[ol+1]&&cluster===outer&&count>0&&count<=4,"physical source group identity");
    const sLane=((rec[2]>>>7)&1)|((rec[2]>>>14)&2)|((rec[2]>>>21)&4)|((rec[2]>>>28)&8)|((rec[3]>>>25)&16);
    const hdr=header+outer*8,tc=(dirs[hdr+2]>>>8)&255,hot=(dirs[hdr+1]&0x20000000)!==0;
    for(let k=0;k<count;k++)ok(((rec[2]>>>(k*8))&127)<tc,"actual original triangle range");
    if(hot){
     const base=dirs[hdr+3]+sLane*4*9;ok(sLane*4+count<=tc&&base+count*9<=dirs.length,"actual hot triangle bounds");
     for(let k=0;k<count;k++){
      for(let v=0;v<3;v++)for(let j=0;j<3;j++){
       const x=df[base+k*9+v*3+j];for(const b of bounds)ok(x>=b.low[j]&&x<=b.high[j],"nonconservative actual quantized triangle bound");
      }hotTriangles++;
     }
    }else coldGroup++;
    out.push(rec.join(","));
   }
  }
  ok(mask===(nodes[at+3]>>>24)&&(inner+leaf)>0,"actual internal mask valid");
  if(depth===1&&inner>0&&leaf>0)mixed++;
  return out;
 }
 for(let i=0;i<L;i++){
  const x=leaves[i*4+3];
  if((x&0x80000000)===0)continue;
  roots++;const seenN=new Set(),seenL=new Set();
  records[i]=visit(x&0x00ffffff,i,[],seenN,seenL,1).sort();
  ok(seenN.size<=5&&seenL.size<=32,"unchanged micro resource cap");
 }
 return {records,roots,mixed,activeNodes,activeLeafGroups,hotTriangles,coldGroup};
}
export async function compareCore8Sah(device,q,rayBuffer,capacity,selected,actualCount,oldBuild,newBuild,traceCode,{spawnFixture}={}){
 ok(q.hasTriangleCache&&q.leasesValid&&!q.hasMissingSubtrees&&!q.hasWindGeometry,"complete actual cached fixture required");
 ok(device.features.has("timestamp-query"),"real timestamp feature");
 const src=q.geometryAttributeResources,source=q.source,O=q.index.cwbvh8NodeCount,L=q.index.cwbvh8LeafCount,header=q.clusterHeaderWordOffset;
 ok(q.cwbvh8Nodes.size===(O+L*5)*80&&q.cwbvh8Leaves.size===(L+L*32)*16,"actual two-level micro resource layout");
 const alloc=[],make=(size,usage=STORAGE())=>{const b=device.createBuffer({size,usage});alloc.push(b);return b;};
 const read=async(b,size=b.size)=>{const r=make(size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),c=device.createCommandEncoder();c.copyBufferToBuffer(b,0,r,0,size);device.queue.submit([c.finish()]);await r.mapAsync(GPUMapMode.READ);const a=new Uint32Array(r.getMappedRange().slice(0));r.unmap();return a;};
 const same=(a,b,scope)=>{ok(a.length===b.length,scope+" length");for(let i=0;i<a.length;i++)if(a[i]!==b[i])throw Error(scope+" word "+i+" A="+a[i]+" B="+b[i]);};
 const cfg=make(32,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 device.queue.writeBuffer(cfg,0,Uint32Array.of(O,L,1,header,(q.directories.size-q.hotTriangleCacheBytes)/4,q.hotTriangleCacheCapacity,0,0));
 const clone=()=>({nodes:make(q.cwbvh8Nodes.size),leaves:make(q.cwbvh8Leaves.size),dirs:make(q.directories.size),facts:make(capacity*80),census:make(capacity*12)});
 const clones=[clone(),clone()];
 const copy=await pipeline(device,`
 @group(0) @binding(0) var<storage,read> src:array<u32>;
 @group(0) @binding(1) var<storage,read_write> dst:array<u32>;
 @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){if id.x<arrayLength(&src)&&id.x<arrayLength(&dst){dst[id.x]=src[id.x];}}
 `,"main","Diagnostic storage copy actual immutable resources");
 const reset=await pipeline(device,`
 struct Leaf{dir:u32,row:u32,first:u32,count:u32}
 @group(0) @binding(0) var<storage,read> dir:array<u32>;
 @group(0) @binding(1) var<storage,read_write> leaves:array<Leaf>;
 @group(0) @binding(2) var<uniform> cfg:vec4u;
 @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
  if id.x<cfg.y{let a=leaves[id.x].dir+8u+leaves[id.x].row*28u;leaves[id.x].first=dir[a+19u];leaves[id.x].count=dir[a+3u];}
 }
 `,"main","Restore actual source outer leaf prefix");
 const buildP=await Promise.all([oldBuild,newBuild].map((s,i)=>pipeline(device,s,"gi_cwbvh8_build_triangles","Actual old/new builder "+i)));
 const trace=await pipeline(device,traceCode,"gi_cwbvh8_trace","Unchanged real compact selected scalar");
 // Diagnostics only: actual paid node, leaf and exact triangle counts.
 const anchors=["remainingBlas-=1u;\n      let leaf = gi_cwbvh8_leaves[leafBase + leafBit];","remainingBlas-=1u;\n      "+'\n',"if (hit.unknown) {"];
 const nodeAnchor="// Commit actual node progress only after a pre-node spill has declined;\n      // a resumed node is not charged twice.\n      remainingBlas-=1u;";
 ok(traceCode.includes(anchors[0])&&traceCode.includes(nodeAnchor)&&traceCode.includes(anchors[2]),"actual scalar census anchors");
 const diagCode="@group(0) @binding(26) var<storage,read_write> counts:array<u32>;\n"+traceCode.replace(anchors[0],"counts[rayIdx*3u+1u]+=1u;\n"+anchors[0]).replace(nodeAnchor,nodeAnchor+"\ncounts[rayIdx*3u]+=1u;").replace(anchors[2],"counts[rayIdx*3u+2u]+=1u;\n"+anchors[2]);
 const diag=await pipeline(device,diagCode,"gi_cwbvh8_trace","Untimed actual geometry census");
 const resetGroups=clones.map(c=>device.createBindGroup({layout:reset.getBindGroupLayout(0),entries:[entry(0,c.dirs),entry(1,c.leaves),entry(2,cfg,16)]}));
 const buildGroups=clones.map((c,i)=>device.createBindGroup({layout:buildP[i].getBindGroupLayout(0),entries:[...src.banks.map((b,j)=>entry(j,b)),entry(4,c.dirs),entry(6,cfg),entry(7,c.nodes),entry(8,c.leaves)]}));
 const traceGroup=(p,c,diagnostic)=>device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[...src.banks.map((b,i)=>entry(i,b)),entry(4,c.dirs),entry(5,c.nodes),entry(6,q.instanceCwbvh),entry(7,source.sourceSnapshot),entry(8,source.records),entry(9,q.top),entry(10,rayBuffer,capacity*48),entry(11,c.facts,capacity*80),entry(14,q.limits,16),entry(15,c.leaves),entry(16,selected),...(diagnostic?[entry(26,c.census)]:[])]});
 const traceGroups=clones.map(c=>traceGroup(trace,c,false)),diagGroups=clones.map(c=>traceGroup(diag,c,true));
 const pass=(cmd,p,g,x,y=1,timestampWrites)=>{const c=cmd.beginComputePass(timestampWrites?{timestampWrites}:undefined);c.setPipeline(p);c.setBindGroup(0,g);if(x===0)c.dispatchWorkgroupsIndirect(selected,16);else c.dispatchWorkgroups(x,y);c.end();};
 const qs=device.createQuerySet({type:"timestamp",count:128}),ts=make(128*8,GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC);
 const tw=i=>({querySet:qs,beginningOfPassWriteIndex:i*2,endOfPassWriteIndex:i*2+1});
 let spawnCount=0;
 try{
  let cmd=device.createCommandEncoder();
  for(const c of clones)for(const [a,b] of [[q.cwbvh8Nodes,c.nodes],[q.cwbvh8Leaves,c.leaves],[q.directories,c.dirs]]){
   const g=device.createBindGroup({layout:copy.getBindGroupLayout(0),entries:[entry(0,a),entry(1,b)]});
   pass(cmd,copy,g,Math.ceil(a.size/4/64));
  }
  const buildOrder=[0,1,1,0];
  for(let j=0;j<buildOrder.length;j++){
   const i=buildOrder[j],c=clones[i];
   cmd.clearBuffer(c.nodes,O*80);cmd.clearBuffer(c.leaves,L*16);
   pass(cmd,reset,resetGroups[i],Math.ceil(L/64));
   pass(cmd,buildP[i],buildGroups[i],Math.min(L,65535),Math.ceil(L/65535),tw(j));
  }
  cmd.resolveQuerySet(qs,0,8,ts,0);device.queue.submit([cmd.finish()]);
  const buildT=new BigUint64Array((await read(ts,64)).buffer);
  const built=await Promise.all(clones.map(async c=>verifyTopology(await read(c.nodes),await read(c.leaves),await read(c.dirs),O,L,header)));
  ok(built[0].roots===built[1].roots&&built[1].mixed>0&&built[1].hotTriangles>0,"real replacement topology activated");
  same(built[0].records.map(x=>JSON.stringify(x??null)),built[1].records.map(x=>JSON.stringify(x??null)),"actual source primitive groups retained");
  if(spawnFixture){cmd=device.createCommandEncoder();pass(cmd,trace,traceGroups[0],0);device.queue.submit([cmd.finish()]);spawnCount=await spawnFixture(await read(clones[0].facts));}
  cmd=device.createCommandEncoder();
  for(let i=0;i<2;i++){cmd.clearBuffer(clones[i].facts);pass(cmd,trace,traceGroups[i],0);}
  device.queue.submit([cmd.finish()]);const [rawA,rawB]=await Promise.all(clones.map(c=>read(c.facts)));same(rawA,rawB,"actual same selected raw facts");
  cmd=device.createCommandEncoder();for(let i=0;i<2;i++){cmd.clearBuffer(clones[i].facts);cmd.clearBuffer(clones[i].census);pass(cmd,diag,diagGroups[i],0);}device.queue.submit([cmd.finish()]);
  same(await read(clones[0].facts),rawA,"A diagnostic raw");same(await read(clones[1].facts),rawB,"B diagnostic raw");
  const work=await Promise.all(clones.map(async c=>{const a=await read(c.census);const sums=[0,0,0];for(let i=0;i<a.length;i++)sums[i%3]+=a[i];return {node:sums[0],leaf:sums[1],triangle:sums[2]};}));
  const order=[0,0,1,1,0,0,0,1,1,0],repeat=4,total=order.length*repeat;
  cmd=device.createCommandEncoder();for(let j=0;j<total;j++)pass(cmd,trace,traceGroups[order[j%order.length]],0,1,tw(j));cmd.resolveQuerySet(qs,0,total*2,ts,0);device.queue.submit([cmd.finish()]);
  const times=new BigUint64Array((await read(ts,total*16)).buffer),samples=Array.from({length:total},(_,i)=>({profile:order[i%order.length],ns:Number(times[i*2+1]-times[i*2])}));
  const med=arr=>{const s=arr.slice().sort((a,b)=>a-b),i=Math.floor(s.length/2);return s.length%2?s[i]:(s[i-1]+s[i])/2;};
  const a=med(samples.filter(x=>x.profile===0).map(x=>x.ns)),b=med(samples.filter(x=>x.profile===1).map(x=>x.ns));
  return {scope:"actual cooked same-source old/new builder, unchanged real selected compact scalar, no natural/full-frame claim",capacity,actualCount,spawnCount,hit:rawA.filter((x,i)=>i%20===0&&x===1).length,unknown:rawA.filter((x,i)=>i%20===0&&x===2).length,bitwise:true,comparedWords:rawA.length,topology:built.map(({records,...x})=>x),work,buildNs:buildOrder.map((profile,i)=>({profile,ns:Number(buildT[i*2+1]-buildT[i*2])})),traceNs:{A:a,B:b,change:b/a-1},samples};
 }finally{await device.queue.onSubmittedWorkDone();qs.destroy();for(const b of alloc)b.destroy();}
}
