import { WORLD_INSTANCE_BOUNDS_WORDS } from "../gpu/WorldInstanceAbi.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../gpu/GpuInstanceAbi.js";
/** Bounded transactional staging only. No resident legacy source table. Each
 * invocation scatters one complete CPU publication row into World facts. */
export const WORLD_INSTANCE_UPLOAD_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage,read> upload: array<u32>;
@group(0) @binding(1) var<storage,read_write> world: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(num_workgroups) grid:vec3u) {
  let row=id.x+id.y*grid.x*64u;
  if(row>=upload[0]) { return; }
  let mode=upload[1];
  if(mode==1u) {
    let source=4u+row*5u;
    let slot=upload[source];
    let destination=64u+slot*64u+12u;
    for(var i=0u;i<4u;i++) { world[destination+i]=upload[source+1u+i]; }
    return;
  }
  if (mode == 2u) {
    // slot, current/relative affine (24 words), revision, motion flags
    let source = 4u + row * 27u;
    let destination = 64u + upload[source] * 64u;
    for (var word = 0u; word < 24u; word++) {
      world[destination + 16u + word] = upload[source + 1u + word];
    }
    world[destination + 5u] = upload[source + 25u];
    world[destination + 8u] = upload[source + 26u];
    return;
  }
  if (mode == 4u) {
    // Clear all physical row ownership, including stale lineage and bounds.
    let slot = upload[4u + row];
    let destination = 64u + slot * 64u;
    for (var word = 0u; word < 64u; word++) { world[destination + word] = 0u; }
    let bounds = world[1] + slot * ${WORLD_INSTANCE_BOUNDS_WORDS}u;
    for (var word = 0u; word < ${WORLD_INSTANCE_BOUNDS_WORDS}u; word++) { world[bounds + word] = 0u; }
    return;
  }
  let source=4u+row*${GPU_INSTANCE_RECORD_STRIDE / 4 + 1}u;
  let slot=upload[source];
  let at=source+1u;
  let destination=64u+slot*64u;
  for(var i=0u;i<4u;i++) { world[destination+i]=upload[at+i]; }
  world[destination+4u]=upload[at+11u];
  world[destination+5u]=upload[at+40u];
  world[destination+6u]=upload[at+42u];
  world[destination+7u]=upload[at+43u];
  world[destination+8u]=upload[at+41u];
  for(var i=16u;i<40u;i++) { world[destination+i]=upload[at+i]; }
  let bounds=world[1]+slot * ${WORLD_INSTANCE_BOUNDS_WORDS}u;
  for(var i=0u;i < ${WORLD_INSTANCE_BOUNDS_WORDS}u; i++) { world[bounds + i] = upload[at + 8u + i]; }
}
`;
