/** Immutable query-source records, indexed by the captured World member ordinal. */
export const GEOMETRY_QUERY_SOURCE_HEADER_BYTES = 256;
export const GEOMETRY_QUERY_SOURCE_STRIDE = 128;
export const GEOMETRY_QUERY_SOURCE_OFFSETS = Object.freeze({
  material: 4,
  currentAffine: 32,
  bounds: 80,
  lineage: 112
});

export function geometryQuerySourceBytes(count: number): number {
  return GEOMETRY_QUERY_SOURCE_HEADER_BYTES + Math.max(1, count) * GEOMETRY_QUERY_SOURCE_STRIDE;
}

export function geometryQuerySourceRowWgsl(slot: string): string {
  return `${GEOMETRY_QUERY_SOURCE_HEADER_BYTES / 4}u + (${slot}) * ${GEOMETRY_QUERY_SOURCE_STRIDE / 4}u`;
}

/** Reuse the existing query math value; fields outside this product are zero. */
export function geometryQuerySourceReaderWgsl(name: string, group: number, binding: number): string {
  return /* wgsl */ `
@group(${group}) @binding(${binding}) var<storage, read> ${name}: array<u32>;
fn query_source_count() -> u32 { return ${name}[0]; }
fn query_source_vec4(at: u32) -> vec4f {
  return bitcast<vec4f>(vec4u(${name}[at], ${name}[at + 1u], ${name}[at + 2u], ${name}[at + 3u]));
}
fn query_source_lineage(slot: u32) -> vec4u {
  let at = ${geometryQuerySourceRowWgsl("slot")} + ${GEOMETRY_QUERY_SOURCE_OFFSETS.lineage / 4}u;
  return vec4u(${name}[at], ${name}[at + 1u], ${name}[at + 2u], ${name}[at + 3u]);
}
fn query_source_load(slot: u32) -> EEngineInstanceRecord {
  var result: EEngineInstanceRecord;
  if (slot >= query_source_count()) { return result; }
  let at = ${geometryQuerySourceRowWgsl("slot")};
  result.geometry_record_index = ${name}[at];
  result.material_handle = ${name}[at + 1u];
  result.flags = ${name}[at + 2u];
  result.dynamic_revision = ${name}[at + 4u];
  result.product_table_slot = ${name}[at + 5u];
  result.instance_lifetime_generation = ${name}[at + 6u];
  let affine = at + ${GEOMETRY_QUERY_SOURCE_OFFSETS.currentAffine / 4}u;
  result.current_affine_0 = query_source_vec4(affine);
  result.current_affine_1 = query_source_vec4(affine + 4u);
  result.current_affine_2 = query_source_vec4(affine + 8u);
  let bounds = at + ${GEOMETRY_QUERY_SOURCE_OFFSETS.bounds / 4}u;
  result.bounds_min = vec4f(query_source_vec4(bounds).xyz, bitcast<f32>(${name}[at + 3u]));
  result.bounds_max = query_source_vec4(bounds + 4u);
  return result;
}
`;
}
