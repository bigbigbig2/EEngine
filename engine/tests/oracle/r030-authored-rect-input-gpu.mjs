/** Isolated source-input gate. Copy to engine/tests/oracle and apply companion hook patch.
 * Uses the actual renderer SceneLights owner and GPULightCollection's live buffer.
 * NOT a full MegaLights visibility or direct/indirect integration gate. */
import assert from "node:assert/strict";
import { RectAreaLight } from "../../.test-dist/light/RectAreaLight.js";
import { setInternalAuthoredDirectionalEmitter } from "../../.test-dist/light/InternalLightRadiometry.js";
import { LIGHT_DATABASE_READ_WGSL, RECT_AREA_LIGHT_DESCRIPTOR, GPULightCollection } from "../../.test-dist/gpu/LightDatabase.js";

const center = [-1.2,0,0], half = .9;
const corners = [-1,1].flatMap(x=>[-1,1].map(y=>[center[0]+half*x,half*y,0]));
export function addAuthoredRectProposal(scene,profile) {
  const light=new RectAreaLight();
  light.name="r030-source-profile-real-matched-proposal";
  light.position.set(...center); light.quaternion.set(0,1,0,0);
  light.width=2*half; light.height=2*half;
  light.casts_shadow=true; light.twoSided=false; light.areaRole="direct";
  // Nominal packed positive power admits the proposal. Its actual sampled Le is
  // the source graph, NEVER this nominal value. Different nominal/color is a control.
  light.radiance=.37;
  setInternalAuthoredDirectionalEmitter(light,{profile,geometryIdentity:"r030-window-plus",corners,authoredNormal:[0,0,1]});
  scene.add(light);
  return light;
}
const near=(a,b,tol,label)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<tol*Math.max(1,Math.abs(b)),`${label}: ${a} vs ${b}`);
export async function auditAuthoredRectProposal({renderer,scene,device,rows,reqs}) {
  const owner=renderer._environments.get(scene).lights;
  assert.ok(owner instanceof GPULightCollection,"must bind actual local light collection, not reconstructed bytes");
  assert.ok(owner.publicationRevision>0);
  assert.equal(owner.activeLocalLightIds.length,1,"one admitted Rect only");
  const tuple=owner.activeLocalLightIds[0]; assert.equal(tuple>>>24,2,"real Rect tuple");
  const slot=tuple&0xffffff;
  assert.equal(owner.activeShadowedRectAreaLightCount,1,"genuinely shadowed proposal route");
  const controls=[2,3,4,0].map(i=>({row:rows[i],request:reqs[i]}));
  const source=`
${LIGHT_DATABASE_READ_WGSL}
@group(0) @binding(0) var<storage,read> liveLights:array<u32>;
struct Input { posSlot:vec4f, wo:vec4f };
struct Output { directLe:vec4f, sampledLe:vec4f, dirDist:vec4f, endpointPdf:vec4f };
@group(0) @binding(1) var<storage,read> inputs:array<Input>;
@group(0) @binding(2) var<storage,read_write> output:array<Output>;
@compute @workgroup_size(4) fn main(@builtin(global_invocation_id) id:vec3u) {
 if(id.x>=arrayLength(&inputs)){return;}
 let i=inputs[id.x];let slot=u32(i.posSlot.w);
 let rec=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&liveLights,slot);
 let direct=authored_rect_le(&liveLights,slot,rec,i.wo.xyz);
 // Existing actual explicit area proposal at center to overlap actual world hits.
 let sample=authored_rect_sample_incident(&liveLights,slot,rec,i.posSlot.xyz,vec2f(.5));
 let area=4.0*length(rec.right_half)*length(rec.up_half);
 let cosine=dot(-sample.direction,rec.direction);
 var pdf=0.0;
 if(cosine>0.0&&sample.distance>0.0){pdf=sample.distance*sample.distance/(area*cosine);}
 output[id.x]=Output(vec4f(direct,select(0.0,1.0,authored_rect_needs_sample(rec))),
  vec4f(sample.color*pdf,rec.color.x),vec4f(sample.direction,sample.distance),
  vec4f(i.posSlot.xyz+sample.direction*sample.distance,pdf));
}`;
  const buffers=[];
  const make=(label,size,usage)=>{const b=device.createBuffer({label,size,usage});buffers.push(b);return b;};
  try{
    const input=make("actual source proposal controls",controls.length*32,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
    const values=new Float32Array(controls.length*8);
    for(const [i,c] of controls.entries()) values.set([...c.request.origin,slot,...c.request.direction.map(x=>-x),0],i*8);
    device.queue.writeBuffer(input,0,values);
    const out=make("actual source direct sample Le",controls.length*64,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
    const read=make("source direct readback",out.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
    const m=device.createShaderModule({label:"production authored Le/sample from actual renderer light collection",code:source});
    const info=await m.getCompilationInfo();assert.equal(info.messages.filter(x=>x.type==="error").length,0,JSON.stringify(info.messages.map(x=>x.message)));
    const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:m,entryPoint:"main"}});
    const group=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[[0,owner.buffer_data],[1,input],[2,out]].map(([binding,buffer])=>({binding,resource:{buffer}}))});
    const enc=device.createCommandEncoder();const pass=enc.beginComputePass();
    pass.setPipeline(pipe);pass.setBindGroup(0,group);pass.dispatchWorkgroups(1);pass.end();
    enc.copyBufferToBuffer(out,0,read,0,out.size);device.queue.submit([enc.finish()]);await read.mapAsync(GPUMapMode.READ);
    const f=new Float32Array(read.getMappedRange().slice(0));read.unmap();
    const records=controls.map((c,i)=>{
      const a=i*16;
      return {name:c.row.name,worldHit:{identity:[c.row.instance,c.row.material,c.row.product,c.row.generation,c.row.primitive],emission:c.row.emission,direction:c.row.outgoing},directLe:Array.from(f.slice(a,a+3)),needsSample:f[a+3],sampledLe:Array.from(f.slice(a+4,a+7)),nominalPackedR:f[a+7],direction:Array.from(f.slice(a+8,a+11)),distance:f[a+11],endpoint:Array.from(f.slice(a+12,a+15)),pdf:f[a+15]};
    });
    for(const [i,r] of records.entries()){
      assert.equal(r.needsSample,1);
      if(i===3){assert.ok(r.directLe.every(x=>x===0)&&r.sampledLe.every(x=>x===0),"transparent front cannot emit");continue;}
      assert.equal(controls[i].row.status,1);
      assert.ok(r.pdf>0);
      for(let k=0;k<3;k++){
        near(r.directLe[k],r.worldHit.emission[k],2e-4,"actual world hit/direct Le");
        near(r.sampledLe[k],r.worldHit.emission[k],2e-4,"actual area proposal recovered Le");
        near(r.direction[k],-r.worldHit.direction[k],1e-5,"same actual direction");
        near(r.endpoint[k],center[k],1e-5,"same actual emitter point");
      }
      near(r.distance,controls[i].row.distance,1e-5,"same physical sample distance");
      assert.ok(Math.abs(r.nominalPackedR-r.directLe[0])>1e-3,"nominal proposal color must not replace authored radiance");
    }
    assert.notDeepEqual(records[1].directLe,records[2].directLe,"oblique directional source must vary");
    return {ok:true,publicationRevision:owner.publicationRevision,slot,tuple,records,scope:"real renderer-published light DB + production Rect radiometry/proposal + same scene actual GiExactTrace world hit; fixture geometry, actual Classroom authored source profile; NOT full renderer integrator/visibility gate"};
  }finally{for(const b of buffers)b.destroy();}
}
