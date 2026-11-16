/** World facts are never copied into a View record. All addresses are u32 words. */
export const WORLD_INSTANCE_STRIDE = 256;
export const WORLD_INSTANCE_BOUNDS_STRIDE = 32;
export const WORLD_INSTANCE_HEADER_BYTES = 256;
export const WORLD_INSTANCE_WORDS = WORLD_INSTANCE_STRIDE / 4;
export const WORLD_INSTANCE_BOUNDS_WORDS = WORLD_INSTANCE_BOUNDS_STRIDE / 4;
export const WORLD_INSTANCE_OFFSETS = Object.freeze({
  geometry: 0,
  material: 4,
  flags: 8,
  debug: 12,
  geometryGeneration: 16,
  dynamicRevision: 20,
  productTableSlot: 24,
  lifetime: 28,
  motionFlags: 32,
  lineage: 48,
  currentAffine: 64,
  previousFromCurrent: 112,
  normal: 160,
  motionNormal: 208
});

export function worldInstanceLayout(capacity: number) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity >= 0xffffffff) {
    throw new RangeError("World instance capacity is outside the complete u32 domain");
  }
  const boundsOffset = WORLD_INSTANCE_HEADER_BYTES + capacity * WORLD_INSTANCE_STRIDE;
  return {
    capacity,
    recordsOffset: WORLD_INSTANCE_HEADER_BYTES,
    boundsOffset,
    bytes: Math.ceil((boundsOffset + capacity * WORLD_INSTANCE_BOUNDS_STRIDE) / WORLD_INSTANCE_STRIDE) * WORLD_INSTANCE_STRIDE
  };
}

/** Requires GPU_INSTANCE_RECORD_WGSL for invocation-private mathematical values. */
export function worldInstanceReaderWgsl(name: string, group: number, binding: number): string {
  return /* wgsl */ `
struct WorldInstanceReadRow { vectors: array<vec4u, ${WORLD_INSTANCE_STRIDE / 16}>, }
struct WorldInstanceReadArena {
  header: array<vec4u, ${WORLD_INSTANCE_HEADER_BYTES / 16}>,
  rows: array<WorldInstanceReadRow>,
}
@group(${group}) @binding(${binding}) var<storage, read> ${name}: WorldInstanceReadArena;
fn world_instance_word(at: u32) -> u32 {
  if (at < 64u) { return ${name}.header[at / 4u][at & 3u]; }
  let offset = at - 64u;
  return ${name}.rows[offset / 64u].vectors[(offset / 4u) & 15u][offset & 3u];
}
fn world_instance_count() -> u32 { return world_instance_word(0); }
fn world_instance_vec4(at: u32) -> vec4f {
  let offset = at - 64u;
  return bitcast<vec4f>(${name}.rows[offset / 64u].vectors[(offset / 4u) & 15u]);
}
fn world_instance_geometry(slot: u32) -> u32 { return ${name}.rows[slot].vectors[0].x; }
fn world_instance_flags(slot: u32) -> u32 { return ${name}.rows[slot].vectors[0].z; }
fn world_instance_material(slot: u32) -> u32 { return ${name}.rows[slot].vectors[0].y; }
fn world_instance_model(slot: u32) -> mat4x4f {
  let a = bitcast<vec4f>(${name}.rows[slot].vectors[4]);
  let b = bitcast<vec4f>(${name}.rows[slot].vectors[5]);
  let c = bitcast<vec4f>(${name}.rows[slot].vectors[6]);
  return mat4x4f(vec4f(a.xyz, 0.0), vec4f(b.xyz, 0.0), vec4f(c.xyz, 0.0), vec4f(a.w, b.w, c.w, 1.0));
}
fn world_instance_lineage(slot: u32) -> vec4u {
  return ${name}.rows[slot].vectors[3];
}
fn world_instance_source(slot: u32) -> EEngineInstanceRecord {
  var result: EEngineInstanceRecord;
  if (slot >= world_instance_count()) { return result; }
  let at = 64u + slot * 64u;
  let bounds = world_instance_word(1) + slot * ${WORLD_INSTANCE_BOUNDS_WORDS}u;
  result.geometry_record_index = world_instance_word(at);
  result.material_handle = world_instance_word(at+1u);
  result.flags = world_instance_word(at+2u);
  result.debug_id = world_instance_word(at+3u);
  result.bounds_min = vec4f(world_instance_vec4(bounds).xyz, bitcast<f32>(world_instance_word(at+4u)));
  result.bounds_max = world_instance_vec4(bounds+4u);
  result.current_affine_0 = world_instance_vec4(at+16u);
  result.current_affine_1 = world_instance_vec4(at+20u);
  result.current_affine_2 = world_instance_vec4(at+24u);
  result.previous_from_current_affine_0 = world_instance_vec4(at+28u);
  result.previous_from_current_affine_1 = world_instance_vec4(at+32u);
  result.previous_from_current_affine_2 = world_instance_vec4(at+36u);
  result.dynamic_revision = world_instance_word(at+5u);
  result.motion_flags = world_instance_word(at+8u);
  result.product_table_slot = world_instance_word(at+6u);
  result.instance_lifetime_generation = world_instance_word(at+7u);
  return result;
}
fn world_instance_normal(slot: u32, motion: bool, column: u32) -> vec4f {
  return bitcast<vec4f>(${name}.rows[slot].vectors[select(10u,13u,motion) + column]);
}
`;
}
