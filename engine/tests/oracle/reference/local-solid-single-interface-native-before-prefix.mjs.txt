import assert from 'node:assert/strict';
import {Renderer} from '../../.test-dist/render/pipeline/RendererCore.js';
import {Scene} from '../../.test-dist/scene/Scene.js';
import {Mesh} from '../../.test-dist/scene/Mesh.js';
import {BoxGeometry} from '../../.test-dist/geometry/BoxGeometry.js';
import {PerspectiveCamera} from '../../.test-dist/camera/PerspectiveCamera.js';
import {StandardMaterial} from '../../.test-dist/material/StandardMaterial.js';
import {DrawSide} from '../../.test-dist/material/enums.js';
import {SecondaryTransport} from '../../.test-dist/render/gi/SecondaryTransport.js';
import {evaluationImageKernels} from './texture-fixture.mjs';

// A tiny actual standard rough solid, matching the real balustrade family.
// This uses the real current compact GI/Glass profile of the target scene.
// Compare the local complete material producer with the actual original
// Native implementation on the SAME produced closest facts and source lease.
export async function runLocalSolidNativeCurrentGpu(){
 const W=64,H=48,renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:true},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 const original=SecondaryTransport.prototype.encode;
 let device,target,frame=0,active=false,rows=[],sourceEvidence=[],lastRoute=null,lastReason=null,worldRisk=null,lastLocal=null;const errors=[];
 const dispose=row=>{for(const b of row.buffers)b.destroy();};
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;device.addEventListener('uncapturederror',e=>errors.push(e.error.message));
  renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.setToneMapping('neutral');
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.volumetrics.configureHeight({enabled:true,froxelEnabled:false,noiseStrength:0,scattering:[.00015,.00015,.00015],extinction:[.0002,.0002,.0002]});
  const glass=new StandardMaterial();glass.name='current-certified-rough-solid';glass.diffuse_color.set(.94,.98,.97,1);glass.metallic_factor=0;glass.roughness_factor=.018;glass.transmission_factor=.93;glass.ior_factor=1.52;glass.thickness_factor=.25;glass.attenuation_color.set(.88,.96,.94,1);glass.attenuation_distance=1.8;glass.draw_side=DrawSide.Double;
  const slab=Mesh.from(new BoxGeometry(1.6,1.6,.25),glass);scene.add(slab);
  const matte=new StandardMaterial();matte.diffuse_color.set(.65,.55,.5,1);matte.roughness_factor=.85;matte.draw_side=DrawSide.Double;
  const wall=Mesh.from(new BoxGeometry(4,4,.02),matte);wall.position.set(0,0,-1);scene.add(wall);
  const camera=new PerspectiveCamera({aspect:W/H,fov:50,near:.05,far:30});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
  const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});await renderer.prepare(scene);
  SecondaryTransport.prototype.encode=function(command,input,scratch){
    if(input.consumerDomain!=='glass'||!scratch)return original.call(this,command,input,scratch);
    const solids=input.mediumBounds?.uniformSolids??[];
    if(solids.length){sourceEvidence=solids.map(s=>({ordinal:s.ordinal,material:s.material,optics:s.optics,surface:s.surface??null,publication:input.materials.lease.sources.find(src=>src.materialSlot===s.material)?.surfaceSummary,rasterOptical:Array.from(input.materials.lease.sources.find(src=>src.materialSlot===s.material)?.rasterOpticalSource??[])}));}
    let recorded=false;
    const result=original.call(this,command,{...input,diagnosticLocalRoute:(cmd,x)=>{
      if(recorded||!active||x.depth!==1||!solids.some(s=>s.surface))return;recorded=true;
      const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,R=GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST;
      const buffers=[];const make=(size,usage)=>{const b=device.createBuffer({size,usage});buffers.push(b);return b;};
      const copy=(b,size=b.size)=>{const r=make(size,R);cmd.copyBufferToBuffer(b,0,r,0,size);return r;};
      const wh=copy(x.world,64),mh=copy(x.material,48),ah=copy(x.actual,16),worldList=copy(x.world),materialList=copy(x.material),hitBefore=copy(x.hits),matBefore=copy(x.exact),routeMap=copy(x.map),routePaths=copy(x.paths);
      const hitRef=make(x.hits.size,U),matRef=make(x.exact.size,U),ext=make(16,U);cmd.copyBufferToBuffer(x.hits,0,hitRef,0,hitRef.size);cmd.copyBufferToBuffer(x.exact,0,matRef,0,matRef.size);cmd.clearBuffer(ext);
      const packets=this.prepareMaterialPackets(cmd,input.query,input.materials,x.count,x.actual,false);
      const encoded=input.materials.encodeCompactExact(cmd,input.query,x.rays,hitRef,matRef,ext,x.count,x.actual,0,input.feedback,undefined,packets);
      assert.ok(encoded,'actual current unpartitioned Native reference');
      const hitAfter=copy(hitRef),matAfter=copy(matRef);const row={frame,medium:input.mediumEnabled===true||input.fog?.enabled===true,wh,mh,ah,worldList,materialList,hitBefore,matBefore,hitAfter,matAfter,routeMap,routePaths,buffers,aborted:false};rows.push(row);cmd.onAborted.addOne(()=>{row.aborted=true;dispose(row);});
    }},scratch);
    lastRoute=this.lastCommandReceipt?.broadReadiness?.glass??lastRoute;lastReason=result.reason;worldRisk={reason:input.worldQuery.owner.currentRiskReason,topBytes:input.query.topLevelCandidates.top.size,sourceCount:input.query.instanceSource.count,command:command.id,lease:input.worldQuery.epochs.leaseSerial,available:this.graphics.vram_governor.transportAvailableBytes,pressure:this.graphics.vram_governor.underPressure,budget:this.graphics.vram_governor.budgetBytes,compactFacts:scratch.compactFacts,compactMaterials:scratch.compactMaterials,zeroAlpha:input.query.hasQualifiedZeroAlphaGeometry(command),medium:scratch.medium,dielectric:scratch.dielectric};return result;
  };
  const deadline=performance.now()+180000;
  let result=null;
  while(performance.now()<deadline&&frame<96&&!result){
    const before=renderer.frame_count;active=sourceEvidence.some(s=>s.surface);
    while(renderer.frame_count===before&&performance.now()<deadline){renderer.render(view);await new Promise(r=>setTimeout(r,4));}
    assert.ok(renderer.frame_count>before,'actual frame submitted');await device.queue.onSubmittedWorkDone();frame++;
    assert.equal(errors.length,0,errors.join(';'));
    if(!rows.length){
      // Wait for actual lazy source/consumer PSOs before another submitted
      // frame, not thousands of random frames while one shader compiles.
      let q=renderer.pipelinePreparationEvidence();if(q.failed>0)throw Error(`actual production PSO failed ${JSON.stringify(q)}`);
      while((q.active>0||q.queued>0)&&performance.now()<deadline){await new Promise(r=>setTimeout(r,250));q=renderer.pipelinePreparationEvidence();if(q.failed>0)throw Error(`actual production PSO failed ${JSON.stringify(q)}`);}
    }
    const captures=rows;rows=[];
    for(const row of captures){if(row.aborted)continue;const reads=[row.wh,row.mh,row.ah,row.worldList,row.materialList,row.hitBefore,row.matBefore,row.hitAfter,row.matAfter,row.routeMap,row.routePaths];for(const b of reads)await b.mapAsync(GPUMapMode.READ);
      const [wh,mh,ah,wl,ml,h0,m0,h1,m1,route,path]=reads.map(b=>new Uint32Array(b.getMappedRange()));
      const fast=wh[12],local=wh[13],actual=ah[3];
      let tagged=0;for(let i=0;i<actual;i++)tagged+=Number((route[i]>>>31)!==0);
      assert.equal(fast,tagged,JSON.stringify({fast,tagged,local,actual,nativeResidual:mh[3],worldResidual:wh[3]}));
      const misses=new Set(wl.subarray(16,16+wh[3]));let first=null;for(let i=0;i<actual;i++){if(misses.has(i))continue;const pi=route[i]&0x7fffffff,at=4+pi*16;first={lane:i,path:pi,throughputW:path[at+11],localW:path[at+7],fact:Array.from(h0.subarray(i*20,i*20+20))};break;}
      lastLocal={fast,local,actual,nativeResidual:mh[3],worldResidual:wh[3],first};
      if(tagged>0){
        assert.ok(fast<=local&&local<=actual,JSON.stringify(lastLocal));const pending=new Set(ml.subarray(16,16+mh[3]));assert.equal(actual-mh[3],fast,'every fast material exactly replaces one Native lane');
        const cap=m0[m0.length-4],map0=m0[m0.length-2],map1=m1[m1.length-2],g0=h0[h0.length-3],g1=h1[h1.length-3];let compared=0;
        for(let i=0;i<actual;i++){if(pending.has(i)){assert.equal(route[i]>>>31,0,'real residual must retain its original path');continue;}
          assert.equal(route[i]>>>31,1,'local solid bypasses generic medium/field/native');const pi=route[i]&0x7fffffff,capPath=path[0],base=1+((path[1]&1)!==0?6:(path[1]&8)!==0?10:13)*capPath;
          assert.ok(pi<capPath);if(row.medium)assert.equal(path[(base+pi)*4+2],0x3f800000,'actual closed-solid gas segment tag is valid');const e0=m0[map0+i],e1=m1[map1+i];assert.ok(e0<m0[m0.length-3]&&e1<m1[m1.length-3]);
          for(let k=0;k<20;k++)assert.equal(h0[i*20+k],h1[i*20+k],`actual local fact ${i}/${k}`);
          for(let k=0;k<4;k++)assert.equal(h0[g0+i*4+k],h1[g1+i*4+k],`actual local geometry ${i}/${k}`);
          for(let k=0;k<24;k++){assert.equal(m0[i*24+k],m1[i*24+k],`actual Native base ${i}/${k}`);assert.equal(m0[(cap+e0)*24+k],m1[(cap+e1)*24+k],`actual Native optical tail ${i}/${k}`);}compared++;
        }
        assert.equal(compared,fast);result={actual,localGeometry:local,nativeResidual:mh[3],localNative:fast,compared,bitwise:true,exactLocalRouteTags:true,medium:row.medium,frame,previousSource:sourceEvidence,route:lastRoute};
      }
      for(const b of reads)b.unmap();dispose(row);
    }
  }
  assert.ok(result,`real local Native product did not activate: ${JSON.stringify({frame,sourceEvidence,lastRoute,lastReason,worldRisk,lastLocal,errors})}`);
  return {correctnessOnly:true,...result,adapter:renderer.adapter_info};
 }finally{SecondaryTransport.prototype.encode=original;for(const row of rows)if(!row.aborted)dispose(row);target?.destroy();renderer.destroy();}
}
