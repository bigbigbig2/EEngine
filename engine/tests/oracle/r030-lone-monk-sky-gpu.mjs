import assert from "node:assert/strict";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCameraState } from "../../.test-dist/render/GPUCameraState.js";
import { AtmosphereView } from "../../.test-dist/render/environment/AtmosphereView.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import { PhysicalEnvironmentInput } from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import { giWorldEnvironmentWgsl } from "../../.test-dist/shaders/gi/gi_world_environment.js";

// Frozen real Lone Monk input from the original R0.30 actual frame receipt.
// The witness queries existing GPU producers and the same GI physical-sky function,
// not a substitute atmospheric approximation or an output-quality gate.
const sun = [0.30090751157602413,0.7986355100472928,0.5211870984287941];
const irradiance = [163.4074625426115,205.13512122716986,211.961872613448];
const cameraPos = [20,0.8999999761581421,-7.512925148010254];
const directions = [
  [0,1,0], [0,.5,.8660254038], [0,.5,-.8660254038],
  [.8660254038,.5,0], [-.8660254038,.5,0], [.45,.76,.469467783],
  [0,.0871557427,.9961946981]
];
export async function runR030LoneMonkSkyGpu(device) {
  const graphics = new GraphicsContext(device);
  const env = new PhysicalEnvironmentRuntime(device);
  const view = new AtmosphereView(device);
  const cam = new PerspectiveCamera({fov:55.79454206189526,aspect:4/3,near:1.119999885559082});
  cam.position.set(...cameraPos);
  cam.lookAt({x:cameraPos[0],y:cameraPos[1],z:cameraPos[2]-100});
  cam.update();
  const gpuCam = new GPUCameraState(device,cam);
  const input = new PhysicalEnvironmentInput();
  input.setSun(sun,irradiance);
  const n = directions.length;
  const inBuf = device.createBuffer({size:n*16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
  const out = device.createBuffer({size:n*32,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  const read = device.createBuffer({size:n*32,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const rawMap = device.createTexture({size:[1,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING});
  device.queue.writeBuffer(inBuf,0,new Float32Array(directions.flatMap(d=>[...d,0])));
  try {
    await Promise.all([env.preparePipelines(false),view.preparePipelines()]);
    const module = device.createShaderModule({code:giWorldEnvironmentWgsl(true)+
      "\n@group(0) @binding(0) var<storage,read> dirs:array<vec4f>;\n"+
      "@group(0) @binding(1) var<storage,read_write> outputs:array<vec4f>;\n"+
      "@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){\n"+
      "if(id.x>=arrayLength(&dirs)){return;} let dir=normalize(dirs[id.x].xyz);\n"+
      "let position=vec3f(20.0,0.8999999761581421,-7.512925148010254);\n"+
      "let planet=atmosphere_world_to_planet_radius(position,atmosphere.world_to_unit,atmosphere.bottom_radius);\n"+
      "outputs[id.x*2u]=vec4f(gi_environment(position,dir),1.0);\n"+
      "outputs[id.x*2u+1u]=vec4f(atmosphere_sky_radiance_lut(planet,dir,atmosphere,transmittance,sky_view,atmosphere_sampler)*atmosphere.sky_luminance_scale,1.0);\n}"});
    const pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"main"}});
    async function sample(){
      const command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
      const snapshot=input.snapshot();
      const gen=env.record(command.gpu_encoder,snapshot,(buf,data)=>command.writeBuffer(buf,0,data,0,data.byteLength));
      gpuCam.update(command);
      view.encode(command,{parameters:env.parameters,luts:env.luts,snapshot,cameraPosition:cameraPos,
        inverseViewProjection:gpuCam.view_projection_matrix_inverse,environmentGeneration:env.queryGeneration});
      const p=command.gpu_encoder.beginComputePass({label:"R0/source-sky actual GI evaluator"});
      p.setPipeline(pipeline);
      p.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:inBuf}},{binding:1,resource:{buffer:out}}]}));
      p.setBindGroup(1,device.createBindGroup({layout:pipeline.getBindGroupLayout(1),entries:[]}));
      p.setBindGroup(2,device.createBindGroup({layout:pipeline.getBindGroupLayout(2),entries:[
        {binding:2,resource:rawMap.createView()},
        {binding:3,resource:{buffer:env.parameters}},
        {binding:4,resource:env.luts.views.transmittance},
        {binding:5,resource:view.skyView},
        {binding:7,resource:env.luts.sampler}
      ]}));
      p.dispatchWorkgroups(Math.ceil(n/64));p.end();
      command.gpu_encoder.copyBufferToBuffer(out,0,read,0,n*32);
      command.finish();await command.gpuDone;if(gen!==null)env.commit(gen,command.gpuDone);view.commit();
      await read.mapAsync(GPUMapMode.READ);
      const data=new Float32Array(read.getMappedRange().slice(0));read.unmap();
      const rows=directions.map((direction,i)=>({direction,gi:[...data.slice(i*8,i*8+3)],sky:[...data.slice(i*8+4,i*8+7)]}));
      for(const row of rows) assert.ok([...row.gi,...row.sky].every(Number.isFinite));
      return rows;
    }
    const actual=await sample();
    input.setSolarEnabled(false);
    const noSolar=await sample();
    assert.ok(actual.some(r=>r.gi.some(v=>v>0)));
    assert.ok(actual.every(r=>r.gi.every((v,i)=>Math.abs(v-r.sky[i])<1e-5)));
    assert.ok(noSolar.every(r=>r.gi.every(v=>Math.abs(v)<1e-5)));
    return {passed:true,scope:"production Hillaire LUT owner and actual GI sky evaluator; finite directional localization only, no source-model equivalence certificate",
      sun,irradiance,cameraPos,actual,noSolar};
  }finally{
    inBuf.destroy();out.destroy();read.destroy();rawMap.destroy();gpuCam.destroy();view.destroy();env.destroy();graphics.destroy();
  }
}

