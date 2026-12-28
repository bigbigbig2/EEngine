import {GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES} from "../../.test-dist/shaders/gi/gi_surface_direct_abi.js";
import assert from 'node:assert/strict';
import {GiSurfaceCache} from '../../.test-dist/render/gi/GiSurfaceCache.js';
import {GiRenderer} from '../../.test-dist/render/gi/GiRenderer.js';
import {resolveCurrentPhysicalChartProfile} from '../../.test-dist/render/gi/SecondaryTransport.js';
import {StartupOpticalReceipt,StartupOpticalDomainProgress,canCompleteStartupOptical} from '../../.test-dist/render/program/StartupOpticalReceipt.js';
import {giForwardSecondarySeedWgsl,GI_SECONDARY_NUMERIC_WGSL,GI_SECONDARY_BRDF_WGSL} from '../../.test-dist/shaders/gi/gi_forward_secondary.js';
import {giForwardPathArenaBytes} from '../../.test-dist/shaders/gi/gi_forward_incident.js';
import {GI_SCENE_RAY_WGSL,giCompactFactArenaLayout,giCompactFactArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_query.js';
import {GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl,giCompactMaterialArenaLayout,giCompactMaterialArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_material.js';
import {GI_SURFACE_CACHE_CAPACITY as CAP,GI_SURFACE_CACHE_PHYSICAL_CHART_BASE_WORDS as BASE,GI_SURFACE_CACHE_PHYSICAL_CHART_WORDS as WORDS,GI_SURFACE_CACHE_SOURCE_SUPPORT_BIT,GI_SURFACE_CACHE_LIFE,GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS,GI_SURFACE_CACHE_MATERIAL_WORDS,GI_SURFACE_CACHE_INDIRECT_WORDS,GI_SURFACE_CACHE_LOCAL_WORDS,GI_SURFACE_CACHE_KEY_CLAIMING,GI_SURFACE_CACHE_CHART_DEMAND_BIT,giSurfaceCacheSeed,giSurfaceCacheHash,giSurfaceCacheChecksum,giSurfaceCacheAxis} from '../../.test-dist/shaders/gi/gi_surface_cache.js';

/** Actual chart evaluator and actual ordinary response seed, using one real
 * current source cell and eight independent known incident tuples. Separate
 * general physical BRDF oracle checks specialized EON/rough GGX math. */
export async function runJointPhysicalChartConsumerGpu(device,physicalProfile=false){
 // Natural profile: actual compact uniform solid stack + participating gas.
 const dielectric=physicalProfile,uniform=physicalProfile;
 const n=102,baseCount=96,lease=71,epoch=117,frame=23,all=[],U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const make=(size,usage=U,data)=>{const b=device.createBuffer({size,usage});all.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const args=(count=0)=>make(48,U|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT,Uint32Array.of(Math.ceil(count/32),1,1,count,Math.ceil(count/64),1,1,count,Number(count>0),1,1,0));
 const h=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),m=giCompactMaterialArenaLayout(n,0),hit=new Uint32Array(h.bytes/4),hf=new Float32Array(hit.buffer),mat=new Uint32Array(m.bytes/4),mf=new Float32Array(mat.buffer);
 hit.set(giCompactFactArenaFooter(h),h.footerOffset/4);mat.set(giCompactMaterialArenaFooter(m),m.footerOffset/4);mat.fill(0xffffffff,m.mapOffset/4,m.footerOffset/4);
 const rays=new Float32Array(n*12),paths=new Float32Array(giForwardPathArenaBytes(n,dielectric,true,uniform)/4),pu=new Uint32Array(paths.buffer),lanes=new Uint32Array(n*2);pu.set([n,Number(uniform),0,1+n*(dielectric?(uniform?10:17):8)]);
 for(let i=0;i<n;i++){
   const unseen=i>=baseCount,type=unseen?0:i%6,x=unseen?3.025+(i-baseCount)*.003:.015+i*.00045; rays.set([x,.025,1,0,0,0,-1,512],i*12);
   hit.set([1,type===4?99:17,3,0,1,2,10+i%2,0],i*20);hf.set([1,.2,.3,1],i*20+8);hf.set([0,0,1,1],h.geometricOffset/4+i*4);
   const spec=type===2||type===3?.04:0,fr=spec>0?1:0,rough=type===3?.06:.8;
   mf.set([.45,.6,.72,type===0?0:.54,spec,spec,spec,fr,0,0,1,rough,0,0,1,0,0,0,0,1,1,1,1,1],i*24);
   pu.set([1,i,2,0x12345678+i],4+i*16);paths.set([.1,.2,.3,1,.8,.8,.8,1,0,0,0,1],8+i*16);if(dielectric)pu.set([0,lease,1,0x3f800000],4+n*16+i*4);paths.set([1,0,type===5?3:1,0],4+n*(dielectric?(uniform?24:52):16)+i*4);lanes.set([i,i],i*2);
 }
 const rayB=make(rays.byteLength,U,rays),hitB=make(hit.byteLength,U,hit),matB=make(mat.byteLength,U,mat),pathB=make(paths.byteLength,U,paths),laneB=make(lanes.byteLength,U,lanes),chart=make(n*16),actual=args(n),wave=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(frame,n,lease,0));
 const keys=make((CAP+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS)*4),life=make(CAP*4),geometry=make((CAP*(BASE+WORDS)+4)*4),dummies=[make(CAP*GI_SURFACE_CACHE_MATERIAL_WORDS*4),make(CAP*GI_SURFACE_CACHE_INDIRECT_WORDS*4),make(CAP*4),make(CAP*GI_SURFACE_CACHE_LOCAL_WORDS*4)],world=make(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 const axis=giSurfaceCacheAxis([0,0,1]),seed=giSurfaceCacheSeed([0,0,0],axis,0),slot=giSurfaceCacheHash(seed),packF=(x)=>new Uint32Array(new Float32Array([x]).buffer)[0];
 device.queue.writeBuffer(keys,slot*4,Uint32Array.of(giSurfaceCacheChecksum(seed)));device.queue.writeBuffer(life,slot*4,Uint32Array.of((GI_SURFACE_CACHE_LIFE|(2<<16)|GI_SURFACE_CACHE_SOURCE_SUPPORT_BIT)>>>0));
 device.queue.writeBuffer(geometry,slot*16,Uint32Array.of(packF(.035),packF(.025),0,0));device.queue.writeBuffer(geometry,(CAP+slot)*16,Uint32Array.of(0,0,0,axis));
 device.queue.writeBuffer(geometry,(CAP*9+slot*7)*4,Uint32Array.of(lease,17,3,1,2,10,0));
 const chartBase=(CAP*BASE+slot*WORDS)*4;device.queue.writeBuffer(geometry,chartBase,Uint32Array.of(epoch,8,frame,0));// Real publication method and actual GPU copy, with only resource ownership
 // isolated from a full scene. The source is intentionally available while
 // the unrelated world SDF is absent.
 const publicationEncoder=device.createCommandEncoder(),aborted=[];
 const command={closed:false,onAborted:{addOne:f=>aborted.push(f)},allocateStagingSlice(data){return {buffer:make(data.byteLength,GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC,data),offset:0};},copyBufferToBuffer(...a){publicationEncoder.copyBufferToBuffer(...a);}};
 const cache=Object.assign(Object.create(GiSurfaceCache.prototype),{hasPhysicalChart:true,physicalChartPublicationCommand:null,stopped:false,observe(){},keys,life,geometry,material:dummies[0],indirect:dummies[1],sun:dummies[2],worldUniform:world,local:dummies[3]});
 Object.defineProperty(cache,'ready',{value:true});
 const renderer=Object.assign(Object.create(GiRenderer.prototype),{stopped:false,surfaceCache:cache,worldSdf:null});
 assert.equal(renderer.reflectionWorldFallback,null);
 assert.equal(renderer.currentPhysicalChartResources(command),null);
 cache.publishPhysicalChartEpoch(command,epoch,frame);
 const current=renderer.currentPhysicalChartResources(command);
 assert.equal(current.geometry,geometry);assert.equal(current.physicalChartEnabled,true);
 assert.equal(renderer.currentPhysicalChartResources({...command}),null);
 const progress=new StartupOpticalDomainProgress(),session={scene:{},view:{},session:{},sceneEpoch:7,deviceEpoch:1};
 const exact=resolveCurrentPhysicalChartProfile(device,{physicalChartCache:current,allowProvisionalIncident:progress.allowsOrdinary("reflection")},true,dielectric,true);
 assert.equal(exact.chartCache,null);assert.equal(progress.allowsOrdinary("glass"),false);
 // Strict first physical continuation, actual production ordinary seed with
 // no chart binding. Two isolated domain receivers already carry nonzero
 // physically accrued prefixes with zero remaining throughput. Both must
 // publish exact real outgoing, not CPU fabricated estimates.
 const strictState=new Float32Array(paths);for(let i=0;i<2;i++)strictState.set([0,0,0,1],12+i*16);
 const strictPath=make(strictState.byteLength,U,strictState),strictRays=make(n*48),strictMap=make(n*4),strictA=args(2),strictNext=args(),strictOut=make(n*16),strictLocal=make(n*16),strictWave=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(frame-1,n,lease,0));
 const strictCode=giForwardSecondarySeedWgsl(true,true,false,dielectric,true,false,"ordinary",true,true,false,false,false);
 const strictP=await device.createComputePipelineAsync({label:"Actual first strict current outgoing",layout:"auto",compute:{module:device.createShaderModule({code:strictCode}),entryPoint:"main"}});
 const strictEncoder=device.createCommandEncoder(),strictPass=strictEncoder.beginComputePass(),entry=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}});
 strictPass.setPipeline(strictP);strictPass.setBindGroup(0,device.createBindGroup({layout:strictP.getBindGroupLayout(0),entries:[entry(1,strictWave),entry(2,rayB),entry(3,hitB),entry(4,matB),entry(5,strictLocal),entry(6,strictPath),entry(7,strictRays),entry(8,strictMap),entry(9,strictNext),entry(10,strictOut),entry(11,laneB),entry(12,strictA,16)]}));strictPass.dispatchWorkgroupsIndirect(strictA,16);strictPass.end();
 const strictRead=make(32,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);strictEncoder.copyBufferToBuffer(strictOut,0,strictRead,0,32);
 const strictScope={...session,command:strictEncoder,frameIndex:frame-1};
 const strictReceipt=new StartupOpticalReceipt(strictScope,{reflection:["surface"],glass:["resolve"],gi:["surface"]});
 for(const [d,c,k] of [["reflection","surface",0],["glass","resolve",1]]){
   strictReceipt.produce(d,strictEncoder,[strictOut,k],true);strictReceipt.consume(d,c,strictEncoder,[strictOut,k],true);
 }
 const giWait=[{}];strictReceipt.produce("gi",strictEncoder,giWait,true);strictReceipt.consume("gi","surface",strictEncoder,giWait,true);
 let actualGiUnknown;strictReceipt.qualifyGpu("gi",strictEncoder,new Promise(resolve=>{actualGiUnknown=resolve;}),"independent real source pending");
 device.queue.submit([strictEncoder.finish()]);
 const strictActual=strictRead.mapAsync(GPUMapMode.READ).then(()=>{const f=Array.from(new Float32Array(strictRead.getMappedRange()));strictRead.unmap();return f;});
 for(const [d,k] of [["reflection",0],["glass",1]])strictReceipt.qualifyGpu(d,strictEncoder,strictActual.then(v=>({ok:v[k*4+3]===2&&Math.abs(v[k*4]-.1)<1e-6&&Math.abs(v[k*4+1]-.2)<1e-6&&Math.abs(v[k*4+2]-.3)<1e-6,actualDemand:true})),"actual strict positive output incomplete");
 const preliminary=strictReceipt.seal(true,true);let wholeSettled=false;
 const whole=strictReceipt.afterGpu(preliminary).then(v=>{wholeSettled=true;return v;});
 await device.queue.onSubmittedWorkDone();
 for(const d of ["reflection","glass"]){const p=await strictReceipt.afterGpuStrictDomain(preliminary,d);assert.ok(p);progress.observeDomain(strictReceipt,p,session);}
 assert.equal(wholeSettled,false,"unrelated unresolved GPU qualification never owns the proven optical domains");
 assert.equal(progress.allowsOrdinary("reflection"),true);assert.equal(progress.allowsOrdinary("glass"),true);
 actualGiUnknown(false);const strictVerdict=await whole;
 progress.observe(strictReceipt,strictVerdict,session);
 assert.equal(strictVerdict.complete,false);assert.equal(canCompleteStartupOptical(strictVerdict,session),false);assert.equal(progress.allowsOrdinary("reflection"),true);assert.equal(progress.allowsOrdinary("glass"),true);
 const ordinary=resolveCurrentPhysicalChartProfile(device,{physicalChartCache:current,allowProvisionalIncident:progress.allowsOrdinary("reflection")&&progress.allowsOrdinary("glass")},true,dielectric,true);
 const absent=resolveCurrentPhysicalChartProfile(device,{physicalChartCache:null,allowProvisionalIncident:true},true,dielectric,true);
 assert.equal(absent.chartCache,null);assert.equal(absent.chartTask,null);assert.equal(ordinary.chartCache,current);assert.equal(exact.chartTask,ordinary.chartTask);

 const octs=[0x00000000,0x04000800,0x00000a00,0x0710f800,0xf7000000,0xf7100900,0x0300f900,0xfd000600];
 const prodRGB=[.7,1.1,.85],sampleWords=new Uint32Array(32);for(let i=0;i<8;i++)sampleWords.set([octs[i],packF(prodRGB[0]),packF(prodRGB[1]),packF(prodRGB[2])],i*4);device.queue.writeBuffer(geometry,chartBase+16,sampleWords);
 const wu=new Uint32Array(12);wu[7]=lease;wu[10]=packF(1);device.queue.writeBuffer(world,0,wu);
 const expected=make(n*16);
 const pipeline=(label,code,layout='auto')=>device.createComputePipelineAsync({label,layout,compute:{module:device.createShaderModule({code}),entryPoint:'main'}});
 const reference=`${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${GI_SECONDARY_NUMERIC_WGSL}${GI_SECONDARY_BRDF_WGSL}
 @group(0)@binding(0)var<storage,read> exactMaterials:array<u32>;${giCompactMaterialArenaWgsl('exactMaterials',false)}
 @group(0)@binding(1)var<storage,read_write> expected:array<vec4f>;
 fn decode(p:u32)->vec3f{let x=unpack2x16snorm(p);let z=1.0-abs(x.x)-abs(x.y);var v=vec3f(x,z);if z<0.0{v=vec3f((1.0-abs(v.yx))*select(vec2f(-1.0),vec2f(1.0),v.xy>=vec2f(0.0)),v.z);}return normalize(v);}
 @compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){let i=id.x;if i>=arrayLength(&expected){return;}let s=gi_compact_material_load(i);let g=SurfaceGeometry(s.normal.xyz,vec3f(0,0,1),vec3f(0),vec3f(0,0,1));let m=sec_mat(s);var total=vec3f(0.0);let dirs=array<u32,4>(${[octs[1],octs[3],octs[5],octs[7]].map(x=>`${x}u`).join(',')});for(var j=0u;j<4u;j++){let l=decode(dirs[j]);let r=prepare_direct_physical(l,g,m);total+=vec3f(.7,1.1,.85)*(r.diffuse+select(vec3f(0.0),r.specular*PI,i%6u==2u))*(r.no_l/l.z)*.25;}expected[i]=vec4f(total,1.0);}
 `;
 const [production,ref]=await Promise.all([ordinary.chartTask.promise,pipeline('independent general BRDF reference',reference)]);const {evaluate:p,continuedSeed:outP,firstSeed}=production;assert.ok(firstSeed);
 const nextR=make(n*48),nextMap=make(n*4),nextA=args(),out=make(n*16),local=make(n*16),e=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}}),group=(p,j,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(j),entries});
 const cmd=publicationEncoder,pass=cmd.beginComputePass();pass.setPipeline(p);pass.setBindGroup(0,group(p,0,[e(0,actual,16),e(1,wave),e(2,rayB),e(3,hitB),e(4,matB),e(5,pathB),e(6,laneB),e(7,chart)]));pass.setBindGroup(1,group(p,1,[e(0,keys),e(1,life),e(2,geometry),e(3,dummies[0]),e(4,dummies[1]),e(5,dummies[2]),e(6,world),e(7,dummies[3])]));pass.dispatchWorkgroupsIndirect(actual,0);
 pass.setPipeline(ref);pass.setBindGroup(0,group(ref,0,[e(0,matB),e(1,expected)]));pass.dispatchWorkgroups(Math.ceil(n/32));
 pass.setPipeline(outP);pass.setBindGroup(0,group(outP,0,[e(1,wave),e(2,rayB),e(3,hitB),e(4,matB),e(5,local),e(6,pathB),e(7,nextR),e(8,nextMap),e(9,nextA),e(10,out),e(11,laneB),e(12,actual,16),e(15,chart)]));pass.dispatchWorkgroupsIndirect(actual,16);pass.end();
 const unseenCell=giSurfaceCacheSeed([24,0,0],axis,0),unseenSlot=giSurfaceCacheHash(unseenCell);
 const unseenKey=make(32,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),unseenLife=make(32,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
 cmd.copyBufferToBuffer(keys,unseenSlot*4,unseenKey,0,32);cmd.copyBufferToBuffer(life,unseenSlot*4,unseenLife,0,32);
 const reads=[];for(const b of [chart,expected,pathB,out,nextA]){const r=make(b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(b,0,r,0,b.size);reads.push(r);}device.queue.submit([cmd.finish()]);command.closed=true;assert.equal(renderer.currentPhysicalChartResources(command),null);for(const f of aborted)f();assert.equal(cache.physicalChartPublicationCommand,null);await device.queue.onSubmittedWorkDone();for(const r of reads)await r.mapAsync(GPUMapMode.READ);const raw=reads.map(r=>r.getMappedRange()),[actualRGB,refRGB,pathFloats,output]=raw.map(r=>new Float32Array(r)),pathWords=new Uint32Array(raw[2]);let categories=[0,0,0,0,0,0],terminal=0,partial=0,maxError=0;
 for(let i=0;i<n;i++){const t=i%6,c=actualRGB.subarray(i*4,i*4+4);if(i>=baseCount){assert.equal(c[3],0,"new actual demand never publishes provisional");assert.notEqual(output[i*4+3],3);continue;}if(t>=4){assert.equal(c[3],0,'invalid source or medium cannot reconstruct');continue;}if(c[3]===0){assert.notEqual(output[i*4+3],3,'fresh repair cannot publish provisional chart result');continue;}categories[t]++;assert.equal(c[3],t===3?1:2);for(let k=0;k<3;k++){maxError=Math.max(maxError,Math.abs(c[k]-refRGB[i*4+k]));assert.ok(Math.abs(c[k]-refRGB[i*4+k])<2e-4,`physical chart response ${i}/${k}`);}const at=4+i*16;
 if(c[3]===2){assert.equal(pathWords[at],2);assert.equal(output[i*4+3],3);for(let k=0;k<3;k++)assert.ok(Math.abs(output[i*4+k]-([.1,.2,.3][k]+.8*c[k]))<2e-5);terminal++;}else{assert.equal(pathFloats[at+7],2);partial++;}}
 await unseenKey.mapAsync(GPUMapMode.READ);await unseenLife.mapAsync(GPUMapMode.READ);
 const uk=new Uint32Array(unseenKey.getMappedRange()),ul=new Uint32Array(unseenLife.getMappedRange());const claimed=Array.from(uk).map((v,i)=>v===GI_SURFACE_CACHE_KEY_CLAIMING?i:-1).filter(i=>i>=0);
 assert.equal(claimed.length,1,"actual unseen secondary cell is claimed once");assert.ok((ul[claimed[0]]&GI_SURFACE_CACHE_CHART_DEMAND_BIT)!==0,"actual chart demand forwarded to existing world birth");
 unseenKey.unmap();unseenLife.unmap();
 for(let k=0;k<4;k++)assert.ok(categories[k]>0,`actual category ${k} supported`);assert.ok(terminal>0&&partial>0);for(const r of reads)r.unmap();for(const b of all)b.destroy();return {actual:n,categories,terminal,partial,maxError,independentGeneralBRDF:true,sourceAndMediumNegatives:true,directSameCommandPublication:true,strictAndAbsentReject:true,actualProductionAdmission:true,dielectric,uniform,initialSeedCompiled:true,actualUnseenRequests:n-baseCount,uniqueNewWorldCell:claimed.length,unseenSameFrameRepair:true,actualStrictFirstDomainOutputs:2,unrelatedGiPending:true,globalFirstFullNotForged:true,independentDomainsReleased:true,independentUnrelatedUnsettled:true};
}
