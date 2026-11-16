import { worldInstanceReaderWgsl } from "./WorldInstanceAbi.js";
/** View data contains clip only, with a direct physical-slot epoch stamp. */
export const VIEW_INSTANCE_HEADER_BYTES = 256;
export const VIEW_INSTANCE_CLIP_BYTES = 64;
export const VIEW_INSTANCE_STAMP_BYTES = 4;
export function viewInstanceLayout(capacity: number) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity >= 0xffffffff) {
    throw new RangeError("Invalid View instance capacity");
  }
  const clip = VIEW_INSTANCE_HEADER_BYTES;
  const stamp = clip + capacity * VIEW_INSTANCE_CLIP_BYTES;
  // The read view uses complete 64B matrix elements, including the stamp tail.
  return { capacity, clip, stamp, bytes: Math.ceil((stamp + capacity * VIEW_INSTANCE_STAMP_BYTES) / 64) * 64 };
}

/** Invocation-private recovery value, never a storage product. */
export const VIEW_INSTANCE_VALUE_WGSL = /* wgsl */ `
struct EEngineViewInstance {
  source: EEngineInstanceRecord,
  object_to_clip: mat4x4f,
  normal_x: vec4f,
  normal_y: vec3f,
  generation: u32,
  normal_z: vec4f,
  motion_normal_x: vec4f,
  motion_normal_y: vec4f,
  motion_normal_z: vec4f,
}
fn eengine_frame_instance_normal(normal_x: vec4f, normal_y: vec3f, normal_z: vec3f, local: vec3f, geometric: vec3f) -> vec3f {
  if (abs(normal_x.w) < 1e-8) { return geometric; }
  return normalize((mat3x3f(normal_x.xyz, normal_y, normal_z) * local) * sign(normal_x.w));
}
`;

/** Requires one world reader and an existing raw View binding. */
export function viewInstanceReaderWgsl(name: string): string {
  return /* wgsl */ `
fn view_instance_word(at: u32) -> u32 {
  return ${name}[at / 16u].columns[(at / 4u) & 3u][at & 3u];
}
fn view_instance_count() -> u32 { return world_instance_count(); }
fn view_instance_generation(slot: u32) -> u32 {
  if (slot >= view_instance_word(0u)) { return 0u; }
  let epoch = view_instance_word(4u);
  return select(0u, epoch, view_instance_word(view_instance_word(2u) + slot) == epoch);
}
fn view_instance_clip(slot: u32) -> mat4x4f {
  let row = ${name}[${VIEW_INSTANCE_HEADER_BYTES / VIEW_INSTANCE_CLIP_BYTES}u + slot];
  return mat4x4f(bitcast<vec4f>(row.columns[0]), bitcast<vec4f>(row.columns[1]),
    bitcast<vec4f>(row.columns[2]), bitcast<vec4f>(row.columns[3]));
}
fn view_instance_load(slot: u32) -> EEngineViewInstance {
  var result: EEngineViewInstance;
  if (slot >= world_instance_count()) { return result; }
  result.source = world_instance_source(slot);
  result.generation = view_instance_generation(slot);
  if (result.generation == 0u) { return result; }
  result.object_to_clip = view_instance_clip(slot);
  result.normal_x = world_instance_normal(slot,false,0u);
  result.normal_y = world_instance_normal(slot,false,1u).xyz;
  result.normal_z = world_instance_normal(slot,false,2u);
  result.motion_normal_x = world_instance_normal(slot,true,0u);
  result.motion_normal_y = world_instance_normal(slot,true,1u);
  result.motion_normal_z = world_instance_normal(slot,true,2u);
  return result;
}
`;
}

export function viewInstanceBindingsWgsl(name: string, group: number, binding: number): string {
  return (
    `struct ViewInstanceReadRow { columns: array<vec4u, 4>, }
@group(${group}) @binding(${binding}) var<storage,read> ${name}: array<ViewInstanceReadRow>;
` +
    worldInstanceReaderWgsl("world_facts", group, 30) +
    viewInstanceReaderWgsl(name)
  );
}
