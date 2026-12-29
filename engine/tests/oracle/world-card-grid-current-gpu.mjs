import assert from "node:assert/strict";
import {GI_WORLD_CARD_GRID as G,GI_WORLD_CARD_GRID_COVERAGE_OFFSET as COVER,giWorldCardGridBytes,giWorldCardGridBuildWgsl,GI_WORLD_CARD_GRID_MARK_WGSL,GI_WORLD_CARD_GRID_SEAL_WGSL} from "../../.test-dist/shaders/gi/gi_world_card_grid.js";
import {GI_SURFACE_CACHE_GRID_DEMAND_WGSL} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {giWorldCardRadianceWgsl,GI_WORLD_CARD_RESIDUAL_WORDS as RW} from "../../.test-dist/shaders/gi/gi_world_card_radiance.js";
import {GI_SURFACE_CACHE_PRIVATE_LAYOUT as L,GI_SOURCE_CARD_DESCRIPTOR_WORDS as DW} from "../../.test-dist/shaders/gi/gi_surface_attachment.js";
import {GI_CURRENT_LIGHTING_FIELD_CAPACITY as C,GI_CURRENT_LIGHTING_FIELD_WORDS as W,GI_CLF_SPATIAL_MAP_CAPACITY as M,GI_CURRENT_LIGHTING_FIELD_MAGIC as MAGIC} from "../../.test-dist/shaders/gi/gi_current_lighting_field.js";
import {GI_CURRENT_FIELD_OUTGOING_TAG as OUT} from "../../.test-dist/shaders/gi/gi_source_exact_tags.js";
import {GEOMETRY_LAYOUT_V5 as V} from "../../.test-dist/assets/GeometryLayoutV5.generated.js";
import {OEGPACK_V4_GROUP_HEADER_BYTES as GH} from "../../.test-dist/assets/GeometryAbiV4.js";
import {GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES as DH,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES as DC,GEOMETRY_QUERY_DIRECTORY_MAGIC as DM} from "../../.test-dist/gpu/GeometryQueryDirectory.js";
import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_STRIDE as IS,GPU_INSTANCE_RECORD_OFFSETS as O} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {AppearanceGraphBuilder,snapshotAppearanceTexture} from "../../.test-dist/material/AppearanceGraph.js";
import {compileAppearanceGraph} from "../../.test-dist/material/AppearanceGraphCompiler.js";
import {lowerNativeMaterial,nativeMaterialParameters} from "../../.test-dist/shaders/native/native_material.js";
import {Texture} from "../../.test-dist/texture/Texture.js";
import {giSceneMaterialWgsl} from "../../.test-dist/shaders/gi/gi_scene_material.js";

/** Same V5 repacked XY/Z16 AoS position layout and immutable query directory
 * consumed by actual geometry owner. No prefilled geometry cells or sample IDs.
 * One ordinary horizontal triangle and two close parallel triangles from the
 * same source in a disjoint region, intentionally sharing a coarse cell. */
function retainedFixture(productTableSlot=3){
 const xyz=[[0,0,.125],[1.5,0,.125],[0,1.5,.125],
 [2,0,.125],[3.5,0,.125],[2,1.5,.125],
 [2,0,.126953125],[3.5,0,.126953125],[2,1.5,.126953125]];
 const bank=new Uint32Array(128),bv=new DataView(bank.buffer),m=V.meshlet;
 const vertex=128,tri=224;
 bv.setUint8(GH+m.vertexCount,xyz.length);bv.setUint8(GH+m.triangleCount,3);
 bv.setUint16(GH+m.flags,V.meshletFlags.opaque,true);
 bv.setUint32(GH+m.vertexByteOffset,vertex,true);bv.setUint32(GH+m.triangleByteOffset,tri,true);
 for(let i=0;i<xyz.length;i++){const p=xyz[i].map(x=>Math.round(x*4096));bank[vertex/4+2*i]=p[0]|(p[1]<<16);bank[vertex/4+2*i+1]=p[2];}
 for(let i=0;i<3;i++)bank[tri/4+i]=(3*i)|((3*i+1)<<8)|((3*i+2)<<16);
 const directory=new Uint32Array(64),at=DH/4,fmt=new DataView(directory.buffer,4*(at+24),16);
 directory[0]=DM;directory[1]=2;directory[2]=1;directory[3]=directory.byteLength;directory[4]=4;
 directory[at+2]=0;directory[at+3]=3;directory[at+6]=5;directory[at+15]=7;directory[at+18]=48;
 directory[at+20]=0;directory[at+21]=0;directory[at+22]=bank.byteLength;directory[at+23]=4;
 fmt.setUint16(0,8,true);fmt.setUint16(2,3,true);fmt.setInt8(V.vertex.positionStepLog2RecordByte,-12);
 directory.set([103,104,105],48);
 const records=new Uint32Array(3*IS/4),rf=new Float32Array(records.buffer),ord=IS/4;
 const flags=F.Active|F.VirtualGeometry;
 for(const n of [1,2]){
   const q=n*ord;records[q+O.geometry_record_index/4]=5;records[q+O.material_handle/4]=2;
   records[q+O.flags/4]=flags|(n===2?F.AlphaTested:0);
   records[q+O.geometry_generation/4]=4;records[q+O.product_table_slot/4]=productTableSlot;records[q+O.instance_lifetime_generation/4]=1;
   rf.set([1,0,0,0,0,1,0,0,0,0,1,0],q+O.current_affine/4);
 }
 const transforms=new Uint32Array(3*32);transforms[32+30]=1;transforms[64+30]=1;
 // Actual source/cluster task row for source ordinal 1 only. Source 2 is
 // an alpha-tested uncovered leaf, certified by the real mark shader.
 const tasks=Uint32Array.of(1,at,0,3,productTableSlot,4,7,5,0,0,0,0);
 return {bank,directory,records,transforms,tasks,flags};
}
function riskFixture(lease){
 const limit=4,count=limit*2,risk=new Uint32Array(4+count*8),f=new Float32Array(risk.buffer);
 risk.set([count,2,lease,limit]);
 const leaf=(n,lo,hi,ordinal,flags)=>{const k=4+n*8;f.set(lo,k);risk[k+3]=ordinal;f.set(hi,k+4);risk[k+7]=flags;};
 leaf(4,[0,0,.125],[3.5,1.5,.126953125],1,1);
 leaf(5,[-1.5,.25,.5],[-1,.75,1.5],2,3);
 leaf(2,[-1.5,0,.125],[3.5,1.5,1.5],0,3);
 leaf(1,[-1.5,0,.125],[3.5,1.5,1.5],0,3);
 return risk;
}

export async function runWorldCardGridCurrentGpu(device,opticalControl,productTableSlot=3){
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const uniform=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST;
 const all=[];
 const make=(x,usage=U)=>{const b=device.createBuffer({size:typeof x==="number"?x:x.byteLength,usage});all.push(b);if(typeof x!=="number")device.queue.writeBuffer(b,0,x);return b;};
 const pipe=(code,entryPoint="main")=>device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint}});
 const storageLayout=(types)=>device.createBindGroupLayout({entries:types.map((type,binding)=>({binding,visibility:GPUShaderStage.COMPUTE,buffer:{type}}))});
 const emptyLayout=storageLayout([]),cacheLayout=storageLayout(["storage","storage","storage","storage","storage","storage","uniform","storage"]),demandLayout=storageLayout(["read-only-storage","read-only-storage","read-only-storage","storage","read-only-storage"]);
 const admissionPipe=()=>device.createComputePipelineAsync({layout:device.createPipelineLayout({bindGroupLayouts:[emptyLayout,cacheLayout,emptyLayout,demandLayout]}),compute:{module:device.createShaderModule({code:GI_SURFACE_CACHE_GRID_DEMAND_WGSL}),entryPoint:"gi_surface_cache_scene_demand"}});
 const B=(binding,buffer)=>({binding,resource:{buffer}});
 const bind=(p,g,es)=>device.createBindGroup({layout:p.getBindGroupLayout(g),entries:es});
 function dispatch(cmd,p,groups,n=1){const pass=cmd.beginComputePass();pass.setPipeline(p);for(const [g,es] of groups)pass.setBindGroup(g,bind(p,g,es));pass.dispatchWorkgroups(n);pass.end();}
 const read=async(cmd,items)=>{
   const total=items.reduce((s,x)=>s+x[2],0),b=make(total,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
   let offset=0;for(const [src,at,size] of items){cmd.copyBufferToBuffer(src,at,b,offset,size);offset+=size;}
   device.queue.submit([cmd.finish()]);await b.mapAsync(GPUMapMode.READ);
   const copy=b.getMappedRange().slice(0);b.unmap();return copy;
 };
 try{
   const fixture=retainedFixture(productTableSlot),lease=71,frame=7,epoch=13;
   const bank=make(fixture.bank),directory=make(fixture.directory),instances=make(fixture.records),transforms=make(fixture.transforms),tasks=make(fixture.tasks),risk=make(riskFixture(lease));
   const grid=make(giWorldCardGridBytes(3)),header=new Uint32Array(G.headerWords);
   header.set([G.magic,lease,3,3]);device.queue.writeBuffer(grid,0,header);device.queue.writeBuffer(grid,COVER*4,Uint32Array.of(0,0x80000001,0));
   const cells=G.cellsPerLevel*G.levels,sampleCap=128,winners=make(cells*4),samples=make(sampleCap*96),ids=make(sampleCap*4),receipt=make(32),args=make(16);
   const params=make(Uint32Array.of(1,0,sampleCap,0),uniform);
   const [build,seal,emit,mark,admit,route,finish,routeFog]=await Promise.all([
     pipe(giWorldCardGridBuildWgsl(1)),pipe(GI_WORLD_CARD_GRID_SEAL_WGSL),pipe(giWorldCardGridBuildWgsl(1,true)),
     pipe(GI_WORLD_CARD_GRID_MARK_WGSL),admissionPipe(),
     pipe(giWorldCardRadianceWgsl(true,false),"route_world_cards"),pipe(giWorldCardRadianceWgsl(true,false),"finish_world_cards"),
     pipe(giWorldCardRadianceWgsl(true,true),"route_world_cards")
   ]);
   const base=[B(0,bank),B(4,directory),B(5,instances),B(6,tasks),B(7,grid),B(8,params),B(9,winners)];
   const countPipe=await pipe(`@group(0) @binding(0) var<storage,read> receipt:array<u32>;@group(0) @binding(1) var<storage,read_write> args:array<u32>;
    @compute @workgroup_size(1) fn main(){let n=min(receipt[0],128u);args[0]=(n+63u)/64u;args[1]=1u;args[2]=1u;args[3]=n;}`);
   const cardBase=C*L.baseWords,fieldBase=cardBase+32*DW,headerAt=fieldBase+C*W+M*2;
   const field=make((headerAt+16)*4),write=(at,v)=>device.queue.writeBuffer(field,at*4,v);
   const fh=new Uint32Array(16);fh.set([MAGIC,C,lease,frame]);fh[14]=epoch;fh[15]=17;write(headerAt,fh);
   const desc=new Uint32Array(DW);desc.set([0,255,productTableSlot,4]);new Float32Array(desc.buffer).set([1,0,0,0,0,1,0,0,0,0,1,0],4);write(cardBase+DW,desc);
   const keys=make((C+C/32)*4),life=make(C*4),materials=make(C*3*4),indirect=make(C*4*4),sun=make(C*4),local=make(C*2*4);
   const worldUniform=new Uint32Array(16);worldUniform[7]=lease;worldUniform[11]=epoch;
   const world=make(worldUniform,uniform),proof=make(Uint32Array.of(0,0,0));
   let cmd=device.createCommandEncoder();
   dispatch(cmd,build,[[0,base]]);
   dispatch(cmd,seal,[[0,[B(0,grid)]]],Math.ceil(cells/64));
   dispatch(cmd,emit,[[0,[...base,B(10,samples),B(11,receipt),B(12,ids)]]]);
   dispatch(cmd,countPipe,[[0,[B(0,receipt),B(1,args)]]]);
   dispatch(cmd,mark,[[0,[B(0,grid),B(1,risk),B(2,instances),B(3,transforms)]]]);
   // Actual scene-surface demand allocates and publishes real backing slot,
   // not a host-injected slot or computed hash alias.
   dispatch(cmd,admit,[[0,[]],[1,[B(0,keys),B(1,life),B(2,field),B(3,materials),B(4,indirect),B(5,sun),B(6,world),B(7,local)]],[2,[]],[3,[B(0,samples),B(1,args),B(2,proof),B(3,grid),B(4,ids)]]],Math.ceil(sampleCap/64));
   const gathered=await read(cmd,[[receipt,0,32],[samples,0,samples.size],[ids,0,ids.size],[grid,0,grid.size]]);
   const words=new Uint32Array(gathered),floats=new Float32Array(gathered),sampleOff=8,idOff=sampleOff+sampleCap*24,gridOff=idOff+sampleCap;
   const realCount=words[0];assert.ok(realCount>0&&realCount<=sampleCap,JSON.stringify({receipt:[...words.slice(0,8)]}));
   assert.equal(words[gridOff+COVER+1],0x80000000,"actual complete triangle task");
   assert.equal(words[gridOff+COVER+3]&(1<<5),1<<5,"actual uncovered alpha leaf marked");
   assert.equal(words[gridOff+COVER+3]&(1<<4),0,"covered actual static source is not an uncovered leaf");
   let selected=null;
   for(let i=0;i<realCount;i++){
     const j=sampleOff+i*24,cell=words[idOff+i],side=words[j+7]&1;
     assert.ok(cell>=G.headerWords&&cell<COVER);assert.equal(words[j+8],1);assert.equal(words[j+9],1);
     const p=[...floats.slice(j,j+3)],bary=[...floats.slice(j+16,j+19)];
     assert.ok(Math.abs(bary.reduce((a,b)=>a+b,0)-1)<1e-5&&bary.every(x=>x>=0));
     const cellIndex=(cell-G.headerWords)/G.cellWords,level=Math.floor(cellIndex/G.cellsPerLevel),span=G.sizes[level],coord=p.map(x=>Math.floor(x/span+16));
     assert.equal(cell,G.headerWords+(level*G.cellsPerLevel+coord[0]+G.dimension*(coord[1]+G.dimension*coord[2]))*G.cellWords,"actual emitted sample absolute geometry cell");
     if(words[j+14]===103&&side===1&&Math.abs(p[0]-.25)<1e-5&&Math.abs(p[1]-.25)<1e-5){
       assert.ok(Math.abs(p[0]-1.5*bary[1])<1e-6&&Math.abs(p[1]-1.5*bary[2])<1e-6&&Math.abs(p[2]-.125)<1e-6,"actual packed triangle point reconstructed by emitted barycentrics");
       const published=words[gridOff+cell+4];
       assert.ok(published>0&&published<=C,"actual scene admission direct row");
       selected={i,p,bary,cell,slot:published-1,radiusBits:words[j+7]>>>16};
     }
   }
   assert.ok(selected,JSON.stringify({reason:"missing actual known source sample",realCount}));
   const {p,slot}=selected;
   // Paid field D/I and actual Native nonconstant texture capture fixture.
   // Keep source identity, geometry and captured radius from admission;
   // these explicit local radiometry controls do not claim scene light solve.
   const hp=new Uint32Array(48),hf=new Float32Array(hp.buffer);hp.set([1,1,2,fixture.flags,productTableSlot,4,103,7]);
   hf.set([1,.25,.25,1,.25,.25,0,0],8);hf.set([0,0,1,1,0,0,1,0,1,0,0,1],24);hf.set([.05,0,0,.05],36);hf.set([1,1,1,1],20);
   const g=new AppearanceGraphBuilder(),uv=g.input("uv0",2,"surface",undefined,"uv0"),tex=g.texture(snapshotAppearanceTexture(new Texture(),"linear-rgb"),uv);g.output("baseColor",g.swizzle(tex,[0,1,2]));
   for(const [k,v] of Object.entries({roughness:.8,diffuseRoughness:.6,normalTS:[0,0,1],occlusion:.8,ior:1.5,specularWeight:1,metallic:0}))g.output(k,g.parameter(k,v));
   const rawProgram=lowerNativeMaterial(compileAppearanceGraph(g.build()));
   const program={...rawProgram,source:`@group(1) @binding(0) var tex:texture_2d<f32>;@group(1) @binding(1) var smp:sampler;
     fn native_material_sample_0(base:u32,uv:vec2f,dx:vec2f,dy:vec2f)->vec4f{return textureSampleGrad(tex,smp,uv,dx,dy);}${rawProgram.source}`};
   const texture=device.createTexture({size:[2,2],format:"rgba8unorm",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});all.push(texture);
   device.queue.writeTexture({texture},Uint8Array.of(102,128,153,255,180,25,50,255,30,220,40,255,200,190,20,255),{bytesPerRow:8},[2,2]);
   const sampler=device.createSampler({magFilter:"linear",minFilter:"linear",mipmapFilter:"linear"});
   const capture=await pipe(giSceneMaterialWgsl(program,false,false),"gi_evaluate_material");
   // Match the actual birth row encoding: constant qualification is the
   // captured f32 bits, but b+47 is a *u32 validity flag*, not 1.0 bits.
   // A real capture that does not report meta.w==1.0 stays invalid.
   const publishCapture=await pipe(`@group(0) @binding(0) var<storage,read> captured:array<u32>;
     @group(0) @binding(1) var<storage,read_write> field:array<u32>;
     @group(0) @binding(2) var<uniform> rowAt:vec4u;
     @compute @workgroup_size(1) fn main(){field[rowAt.x+46u]=captured[26u];field[rowAt.x+47u]=u32(captured[27u]==bitcast<u32>(1.0));}`);
   const hit=make(hp),queue=make(Uint32Array.of(0)),counts=make(Uint32Array.of(1,0)),bases=make(Uint32Array.of(0xffffffff,0xffffffff,0)),constants=make(nativeMaterialParameters(rawProgram)),material=make(144),settings=make(Uint32Array.of(0,1,1,0),uniform);
   const rowAt=fieldBase+slot*W;
   const row=new Uint32Array(W),rowF=new Float32Array(row.buffer);
   row[0]=frame+1;row[1]=1|2|8|64|128|512|1024|16384|32768;row[10]=fixture.flags;row[11]=8;row[25]=epoch;row[26]=frame;row[27]=(31<<3)|4|(3<<8);row[28]=frame+1;
   rowF.set([.25,.5,.75],2);rowF.set([.5,1,2],5);rowF[8]=1;rowF[9]=.2;
   // Preserve real radius produced by the source triangle (f16 from the
   // emitted sample); independently decode it without widening it.
   const half=selected.radiusBits;const e=(half>>>10)&31;rowF[45]=e===0?(half&1023)*2**-24:(1+(half&1023)/1024)*2**(e-15);
   const trueRadius=Math.min(p[0],p[1],(1.5-p[0]-p[1])/Math.SQRT2,.25);
   assert.ok(rowF[45]>0&&rowF[45]<=trueRadius+1e-7);write(rowAt,row);
   const n=6,direction=[.125/Math.hypot(.125,.875),0,-.875/Math.hypot(.125,.875)],origin=p.map((v,i)=>v-3*direction[i]);
   const rayData=new Uint32Array(n*8),rayF=new Float32Array(rayData.buffer),answers=new Uint32Array(n*8),probes=new Float32Array(n*8),dirs=new Uint32Array(n);
   function rayAt(i,o,d=direction,hemi=-1,dir=36|64){
     const k=i*8;rayF.set(o,k);rayData[k+3]=i;rayF.set(d,k+4);rayF[k+7]=512;dirs[i]=dir;probes.set([...o,1,0,0,hemi,1],k);
     answers.set([0xaabbccdd,i,0x12345678,0,1,2,3,4],k);
   }
   rayAt(0,origin);rayAt(1,origin,direction,-1,0);rayAt(2,origin,direction,1);
   rayAt(3,[2.25,.25,3],[0,0,-1]);rayAt(4,[1.25,1.25,3],[0,0,-1]);rayAt(5,[-1.25,.5,3],[0,0,-1]);
   const rays=make(rayData),rayCount=make(Uint32Array.of(n)),out=make(answers),residual=make((4+RW*n)*4),config=make(Uint32Array.of(lease,1|(8<<8),1,n),uniform),directions=make(dirs),receivers=make(probes);
   const routeEntries=[B(0,rays),B(1,rayCount),B(2,out),B(3,grid),B(4,residual),B(5,field),B(6,risk),B(7,config),B(8,directions),B(9,receivers),B(10,life)];
   cmd=device.createCommandEncoder();
   dispatch(cmd,capture,[[0,[B(0,hit),B(1,queue),B(2,counts),B(3,bases),B(4,constants),B(5,material),B(6,settings)]],[1,[{binding:0,resource:texture.createView()},{binding:1,resource:sampler}]]]);
   cmd.copyBufferToBuffer(material,48,field,(rowAt+32)*4,48);
   cmd.copyBufferToBuffer(material,96,field,(rowAt+44)*4,4);
   const captureRow=make(Uint32Array.of(rowAt,0,0,0),uniform);
   dispatch(cmd,publishCapture,[[0,[B(0,material),B(1,field),B(2,captureRow)]]]);
   dispatch(cmd,route,[[0,routeEntries]]);
   dispatch(cmd,finish,[[0,[B(4,residual)]]]);
   const result=await read(cmd,[[out,0,out.size],[residual,0,residual.size],[material,0,material.size],[field,rowAt*4,W*4],[field,(C*9+slot*7)*4,28]]);
   const w=new Uint32Array(result),f=new Float32Array(result),ro=n*8,mo=ro+4+RW*n,fo=mo+36;
   assert.ok(Math.abs(f[mo+12]-.4)<1e-6&&Math.abs(f[mo+13]-128/255)<1e-6&&Math.abs(f[mo+14]-.6)<1e-6,"actual Native textured source capture");
   assert.equal(f[fo+46],0,"real textured nonconstant material");assert.equal(f[mo+27],1,"actual capture qualification");assert.equal(w[fo+47],1,"actual birth encodes validity as u32");
   assert.deepEqual([...w.slice(fo+W,fo+W+7)],[lease,1,2,productTableSlot,4,103,7],"actual admission published source identity in selected backing field row");
   assert.equal(w[7],OUT,JSON.stringify({hits:[...w.slice(0,ro)],residual:[...w.slice(ro,mo)],row:[...w.slice(fo,fo+W)],selected}));
   assert.ok(f[4]>0&&f[5]>0&&f[6]>0);assert.equal(w[4*8],3,"genuine finite empty world segment completed sky");
   const pending=new Map();
   for(let i=0;i<w[ro+3];i++){const k=ro+4+i*RW;pending.set(w[k],{ordinal:w[k+1],lo:f[k+2],hi:f[k+3],triangle:w[k+4]});}
   for(const i of [1,2,3,5])assert.deepEqual(w.slice(i*8,i*8+8),answers.slice(i*8,i*8+8),"original unresolved lane "+i);
   assert.equal(pending.size,4);assert.equal(pending.get(1)?.ordinal,1,"known plane, unsupported material footprint bounded instance");
   assert.ok(pending.get(1).lo<=3&&pending.get(1).hi>=3);
   assert.equal(pending.get(1).triangle,0,"actual unique merged current leaf/lane address");
   assert.equal(pending.get(3)?.ordinal,0xffffffff,"near distinct planes require exact world");assert.equal(pending.get(5)?.ordinal,0xffffffff,"unrepresented alpha source cannot become sky");
   // A real previous grid address may remain while its resident lighting
   // source row is revoked. Neither an unpublished nor reclaimed current
   // address can replace this ray's original precise request.
   const checkUnavailable=async()=>{device.queue.writeBuffer(out,0,answers);device.queue.writeBuffer(residual,0,new Uint32Array(4+RW*n));const enc=device.createCommandEncoder();dispatch(enc,route,[[0,routeEntries]]);dispatch(enc,finish,[[0,[B(4,residual)]]]);const result=new Uint32Array(await read(enc,[[out,0,32],[residual,0,residual.size]]));assert.deepEqual([...result.slice(0,8)],[...answers.slice(0,8)]);assert.ok(result[11]>0);};
   const aliases=[];for(let cell=G.headerWords;cell<COVER;cell+=G.cellWords)for(const side of [4,13])if(words[gridOff+cell+side]===slot+1)aliases.push(cell+side);
   assert.ok(aliases.includes(selected.cell+4),"actual published source aliases");
   for(const at of aliases)device.queue.writeBuffer(grid,at*4,Uint32Array.of(0));await checkUnavailable();
   for(const at of aliases)device.queue.writeBuffer(grid,at*4,Uint32Array.of(slot+1));
   write(C*9+slot*7,Uint32Array.of(0));await checkUnavailable();write(C*9+slot*7,Uint32Array.of(lease));
   const optical=opticalControl?await opticalControl(device,{make,pipe,dispatch,read,B,uniform,grid,field,risk,life,p,origin,direction,lease,slot,selected,fixture,expectedLo:[...f.slice(4,7)],gridWords:words,gridOff,sourceDirectory:DH/4}):undefined;
   // Same original positive ray, but enabled actual local-volume fog has no
   // broad support and must retain the original lane.
   const envData=new Uint32Array(208/4);envData[10]=1;const env=make(envData,uniform);
   const fogData=new Uint32Array(320/4);fogData[56]=1;fogData[57]=1;const fog=make(fogData,uniform);
   device.queue.writeBuffer(out,0,answers);device.queue.writeBuffer(residual,0,new Uint32Array(4+RW*n));
   device.queue.writeBuffer(config,0,Uint32Array.of(lease,1|(8<<8),1,1));
   cmd=device.createCommandEncoder();
   dispatch(cmd,routeFog,[[0,routeEntries],[1,[B(0,env),{binding:1,resource:texture.createView()},{binding:2,resource:texture.createView()},{binding:3,resource:texture.createView()},{binding:4,resource:sampler},B(5,fog)]]]);
   const fogResult=new Uint32Array(await read(cmd,[[out,0,32],[residual,0,32]]));
   assert.deepEqual(fogResult.slice(0,8),answers.slice(0,8),"local-volume fog remains actual unresolved ray");assert.equal(fogResult[11],1);
   // Same real source and covered triangle, now using the ordinary world
   // direct-light any-hit owner. Toggle only current authored shadow flags;
   // the aged geometry product is deliberately left unchanged. A confident
   // physical blocker must skip Core8 while the no-shadow source must retain
   // the original ray, never reuse a prior blocked observation.
   const worldRoute=await pipe(giWorldCardRadianceWgsl(false,false),"route_world_cards");
   const slots=make(Uint32Array.of(slot));const shadowRay=rayData.slice(0,8);shadowRay[3]=1;
   device.queue.writeBuffer(rays,0,shadowRay);device.queue.writeBuffer(config,0,Uint32Array.of(lease,0,1,1));
   const shadowEntries=[B(0,rays),B(1,rayCount),B(2,out),B(3,grid),B(4,residual),B(5,field),B(6,risk),B(7,config),B(8,slots),B(10,life),B(11,instances)];
   const shadowControl=async (casts)=>{
     device.queue.writeBuffer(instances,IS+O.flags,Uint32Array.of(fixture.flags|(casts?F.CastsShadow:0)));
     device.queue.writeBuffer(out,0,answers);device.queue.writeBuffer(residual,0,new Uint32Array(4+RW*n));
     const encoder=device.createCommandEncoder();dispatch(encoder,worldRoute,[[0,shadowEntries]]);
     return new Uint32Array(await read(encoder,[[out,0,32],[residual,0,32]]));
   };
   const blocked=await shadowControl(true);assert.equal(blocked[0],1,"actual opaque source casts shadow");assert.equal(blocked[11],0);
   const noShadow=await shadowControl(false);assert.deepEqual(noShadow.slice(0,8),answers.slice(0,8),"same physical geometry without authored shadow preserves precision debt");assert.equal(noShadow[11],1);
   return {productTableSlot,unpublishedAddressRetainedExact:true,reclaimedAddressRetainedExact:true,actualGeometrySamples:realCount,actualSelected: selected,actualNativeTexture:[...f.slice(mo+12,mo+16)],directActualCardLo:[...f.slice(4,7)],fastDirect:1,genuineSky:1,exactOriginal:4,boundedRefinement:pending.get(1),fogRefused:true,worldOpaqueAnyHit:1,shadowFlagChangeRetained:true,noCompleteCore8PipelineEncoded:true,...(optical!==undefined?{optical}:{})};
 }finally{for(const x of all)x.destroy();}
}
