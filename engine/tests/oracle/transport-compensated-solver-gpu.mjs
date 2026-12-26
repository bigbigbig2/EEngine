// Copy to .local/validation/R4-R5, import through actual device oracle.
// This is the current shipped storage writer and solver reader, not a JS replica.
import {GI_SURFACE_CACHE_LOOKUP_WGSL,GI_SURFACE_CACHE_CAPACITY,
 GI_SURFACE_CACHE_GEOMETRY_WORDS,GI_SURFACE_CACHE_IDENTITY_WORDS,GI_SURFACE_CACHE_SOURCE_WORDS,
 GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS,GI_SURFACE_CACHE_SERVICE_WORDS,GI_SURFACE_CACHE_SOLVER_LOW_WORDS
} from "../../../engine/.test-dist/shaders/gi/gi_surface_cache.js";
export async function runActualCompensatedSolverControl(device){
 const C=GI_SURFACE_CACHE_CAPACITY, lowBase=C*(GI_SURFACE_CACHE_GEOMETRY_WORDS+GI_SURFACE_CACHE_IDENTITY_WORDS+1+GI_SURFACE_CACHE_SOURCE_WORDS+GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS+GI_SURFACE_CACHE_SERVICE_WORDS);
 const mod=device.createShaderModule({label:"actual compensated world-cache solver",code:GI_SURFACE_CACHE_LOOKUP_WGSL+`
 @group(0) @binding(0) var<storage,read_write> out:array<vec4f>;
 @group(0) @binding(1) var<storage,read_write> oldPersistent:array<atomic<u32>>;
 fn old_half(v:vec3f)->vec3f{
  // Observable persistent packed words; prevent optimizing a local pack/unpack pair away.
  atomicStore(&oldPersistent[0u],pack2x16float(v.xy));
  atomicStore(&oldPersistent[1u],pack2x16float(vec2f(v.z,0.0)));
  return vec3f(unpack2x16float(atomicLoad(&oldPersistent[0u])),unpack2x16float(atomicLoad(&oldPersistent[1u])).x);
 }
 @compute @workgroup_size(1) fn solve(){
  let goal_value=vec3f(.973*3.14159265359,-.973*3.14159265359,.973*3.14159265359);
  let seed=old_half(goal_value+vec3f(-.012,.012,.012));
  gi_surface_cache_write_indirect(0u,seed,20.0);
  var float_reference=seed;var old=seed;
  for(var i=0u;i<128u;i++){
   let p=gi_surface_cache_read_indirect_solver(0u).xyz;
   gi_surface_cache_write_indirect(0u,p+(goal_value-p)*.05,20.0);
   float_reference=float_reference+(goal_value-float_reference)*.05;
   old=old_half(old+(goal_value-old)*.05);
  }
  out[0]=vec4f(goal_value,20.0);out[1]=vec4f(seed,20.0);
  out[2]=vec4f(old,20.0);out[3]=vec4f(float_reference,20.0);
  out[4]=gi_surface_cache_read_indirect_solver(0u);
  out[5]=gi_surface_cache_read_indirect(0u);
  let before=gi_surface_cache_read_indirect_solver(0u);
  gi_surface_cache_write_indirect(0u,before.xyz,.25);
  out[6]=gi_surface_cache_read_indirect_solver(0u);
  // Fresh complete tuple with dirty-clamped history has actual alpha=1.
  gi_surface_cache_write_indirect(0u,vec3f(2.12345,0.0,-2.12345),1.0);
  out[7]=gi_surface_cache_read_indirect_solver(0u);
  gi_surface_cache_write_indirect(0u,vec3f(0.0),0.0);
  out[8]=gi_surface_cache_read_indirect_solver(0u);
  gi_surface_cache_write_indirect(1u,vec3f(1.0/1073741824.0,-1.0/1073741824.0,0.0),1.0);
  out[9]=gi_surface_cache_read_indirect_solver(1u);
  out[10]=gi_surface_cache_read_indirect(1u);
 }`});
 const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:mod,entryPoint:"solve"}});
 const buffer=(size,usage)=>device.createBuffer({size,usage});
 const g=buffer((lowBase+C*GI_SURFACE_CACHE_SOLVER_LOW_WORDS)*4,GPUBufferUsage.STORAGE);
 const i=buffer(2*16,GPUBufferUsage.STORAGE),o=buffer(11*16,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
 const r=buffer(11*16,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),oldPersistent=buffer(8,GPUBufferUsage.STORAGE);
 try{
  const b0=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:o}},{binding:1,resource:{buffer:oldPersistent}}]});
  const b1=device.createBindGroup({layout:pipe.getBindGroupLayout(1),entries:[{binding:2,resource:{buffer:g}},{binding:4,resource:{buffer:i}}]});
  const enc=device.createCommandEncoder();const p=enc.beginComputePass();p.setPipeline(pipe);p.setBindGroup(0,b0);p.setBindGroup(1,b1);p.dispatchWorkgroups(1);p.end();enc.copyBufferToBuffer(o,0,r,0,176);device.queue.submit([enc.finish()]);
  await r.mapAsync(GPUMapMode.READ);const raw=new Float32Array(r.getMappedRange()).slice();r.unmap();
  const rows=Array.from({length:11},(_,j)=>Array.from(raw.slice(j*4,j*4+4)));
  for(let k=0;k<3;k++){
   // Magnitude increasing from below stalls on this actual persistent half field
   // in both signed channels. The third approaches from above (directed rounding
   // control); it must not be required to stall if the actual GPU rounds downward.
   if(k<2&&(rows[2][k]!==rows[1][k]||Math.abs(rows[2][k]-rows[0][k])<.008))throw Error("old below-magnitude repeated half-rounding did not stall "+JSON.stringify({channel:k,rows}));
   if(k===2&&Math.abs(rows[2][k]-rows[0][k])>Math.abs(rows[1][k]-rows[0][k]))throw Error("old above-magnitude control diverged");
   if(Math.abs(rows[4][k]-rows[3][k])>1e-6||Math.abs(rows[4][k]-rows[0][k])>.0001)throw Error("actual compensated normal recurrence deviates from f32");
   if(Math.abs(rows[5][k]-rows[4][k])>.001||rows[6][k]!==rows[4][k]||rows[6][3]!==.25)throw Error("public half or actual dirty-count carry changed");
   if(rows[8][k]!==0)throw Error("actual fresh reset retained old low bits");
  }
  if(rows[7][0]!==Math.fround(2.12345)||rows[7][1]!==0||rows[7][2]!==Math.fround(-2.12345)||rows[8][3]!==0)throw Error("actual dirty replacement not exact");
  if(rows[9][0]!==2**-30||rows[9][1]!==-(2**-30)||rows[10][0]!==0||rows[10][1]!==0)throw Error("tiny residual lost or public field changed");
  return {goal_value:rows[0],legacySeed:rows[1],legacyStall:rows[2],float32Reference:rows[3],actualSolver:rows[4],actualPublicHalf:rows[5],dirtyCountCarry:rows[6],dirtyReplacement:rows[7],reset:rows[8],tiny:rows[9],tinyPublic:rows[10]};
 }finally {g.destroy();i.destroy();o.destroy();r.destroy();oldPersistent.destroy();}
}
