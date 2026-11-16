import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { worldInstanceReaderWgsl } from "../gpu/WorldInstanceAbi.js";

/** Dirty rows only. Each invocation owns both cofactor outputs for one row. */
export const WORLD_INSTANCE_DERIVE_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${worldInstanceReaderWgsl("input_facts", 0, 0).replace("var<storage, read>", "var<storage, read_write>")}
@group(0) @binding(1) var<storage,read> dirty: array<u32>;
fn world_store_vec4(at:u32,value:vec4f) {
  let offset = at - 64u;
  input_facts.rows[offset / 64u].vectors[(offset / 4u) & 15u] = bitcast<vec4u>(value);
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(num_workgroups) grid:vec3u) {
  let at=id.x+id.y*grid.x*64u;
  if(at>=dirty[0]) { return; }
  let slot=dirty[at+1u];
  let source=world_instance_source(slot);
  let model=eengine_instance_current_object_to_world(source);
  let motion=eengine_instance_previous_from_current(source);
  let x=cross(model[1].xyz,model[2].xyz);
  let y=cross(model[2].xyz,model[0].xyz);
  let z=cross(model[0].xyz,model[1].xyz);
  let mx=cross(motion[1].xyz,motion[2].xyz);
  let my=cross(motion[2].xyz,motion[0].xyz);
  let mz=cross(motion[0].xyz,motion[1].xyz);
  let base=64u+slot*64u;
  world_store_vec4(base+40u,vec4f(x,dot(model[0].xyz,x)));
  world_store_vec4(base+44u,vec4f(y,0.0));
  world_store_vec4(base+48u,vec4f(z,0.0));
  world_store_vec4(base+52u,vec4f(mx,dot(motion[0].xyz,mx)));
  world_store_vec4(base+56u,vec4f(my,0.0));
  world_store_vec4(base+60u,vec4f(mz,0.0));
}
`;
